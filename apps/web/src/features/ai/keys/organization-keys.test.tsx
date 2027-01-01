import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AiSetup, aiKey, LOCAL, stubAi } from "../../../../test/support/ai-api";
import {
  byText,
  click,
  closeApp,
  confirmPassword,
  json,
  ORGS,
  openApp,
  openSwitcher,
  pageOf,
  refusal,
  settle,
  switcherPage,
  type,
  WORKSPACES,
} from "../../../../test/support/app";

// The organization's AI keys, the workspaces they serve and its model servers (O-13).

const PERSONAL = { id: "p1", name: "Mine", slug: "mine", type: "personal" as const, org_role: "owner" };
const personalApi = (can_add_ai_servers: boolean) => ({
  organizations: pageOf([...ORGS, { ...PERSONAL, can_add_ai_servers }]),
  workspaces: pageOf([
    ...WORKSPACES,
    { ...WORKSPACES[0], id: "w9", organization_id: "p1", organization_type: "personal", name: "Own" },
  ]),
});
const SERVER = {
  ...LOCAL,
  keys: [
    { id: "key-s", workspace_id: null, label: "Shared local" },
    { id: "key-w", workspace_id: "w2", label: "Own local" },
  ],
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  closeApp();
});

async function open(setup: AiSetup = {}, path = "/o/o1/ai-keys") {
  const stub = stubAi(setup);
  const opened = await openApp(path);
  await settle();
  await settle();
  return { ...stub, ...opened };
}

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`) as HTMLElement;
const all = (id: string) => [...document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];
const dialog = () =>
  document.querySelector<HTMLElement>('[role="dialog"], [role="alertdialog"]') as HTMLElement;
const plain = (element: Element | null) => (element?.textContent ?? "").replace(/[\u2066-\u2069]/g, "");
const main = () => plain(document.querySelector("main"));

async function press(element: HTMLElement) {
  click(element);
  await settle();
}

const noContent = () => new Response(null, { status: 204 });
const boxes = () => [...dialog().querySelectorAll<HTMLElement>('input[type="checkbox"]')];
const sent = (call: { method: string; path: string }) => [call.method, call.path.split("/ai/")[1]];

/** Opens the choice of workspaces of one organization key that serves `held`. */
async function openChoice(held: string[], writes: NonNullable<AiSetup["writes"]>) {
  const stub = await open({ keys: [aiKey({ workspace_ids: held })], writes });
  await press(byId("ai-key-workspaces"));
  return stub;
}

describe("who sees the screen", () => {
  // The switcher holds the organization's pages.
  const listed = async () => {
    await openSwitcher();
    return switcherPage("ai-keys");
  };

  it("is reached from the organization's navigation by its Owner or Admin", async () => {
    const { router } = await open({}, "/o/o1/members");
    click((await listed()) as HTMLElement);
    await settle();
    expect(router.state.location.pathname).toBe("/o/o1/ai-keys");
  });

  it("tells anyone else who manages the keys, and reads nothing", async () => {
    const organizations = pageOf(ORGS.map((org) => (org.id === "o1" ? { ...org, org_role: "member" } : org)));
    const { calls } = await open({ api: { organizations } });
    expect(main()).toContain("Only organization Owners and Admins manage organization keys.");
    expect(await listed()).toBeNull();
    expect(calls).toEqual([]);
  });

  it("shows the owner of a personal organization the servers only, from the navigation", async () => {
    const { calls } = await open({ api: personalApi(true), servers: [SERVER] }, "/o/p1/ai-keys");
    expect(await listed()).not.toBeNull();
    expect(all("ai-server-row")).toHaveLength(1);
    expect(byId("ai-server-add")).not.toBeNull();
    expect(byId("ai-keys")).toBeNull();
    expect(byId("ai-key-add")).toBeNull();
    expect(main()).not.toContain("Choose workspaces");
    expect(calls.filter((call) => call.path.endsWith("/ai/keys"))).toEqual([]);
  });

  it("shows the link from the organization list alone, reading no servers on load", async () => {
    const { calls } = await open({ api: personalApi(true) }, "/w/w9/settings/agents");
    expect(await listed()).not.toBeNull();
    expect(calls.filter((call) => call.path.endsWith("/ai/servers"))).toEqual([]);
  });

  it("is absent from a personal organization where the list says no server can be added", async () => {
    await open({ api: personalApi(false) }, "/o/p1/ai-keys");
    expect(await listed()).toBeNull();
    expect(all("ai-server-row")).toHaveLength(0);
    expect(byId("ai-server-add")).toBeNull();
    expect(main()).toContain("Page not found");
  });
});

describe("organization keys and their workspaces", () => {
  it.each([
    ["none chosen", [], "No workspace uses this key yet."],
    ["two chosen", ["w1", "w2"], "Acme One"],
  ])("says which workspaces a key serves: %s", async (_name, workspace_ids, words) => {
    await open({ keys: [aiKey({ workspace_ids })] });
    expect(plain(byId("ai-key-row"))).toContain(words);
  });

  it("saves the chosen workspaces of its own organization, one write for each change", async () => {
    const { writes } = await open({ keys: [aiKey({ workspace_ids: ["w1"] })] });
    await press(byId("ai-key-workspaces"));
    expect(plain(dialog())).toContain("Workspaces you do not choose cannot use this key.");
    const boxes = [...dialog().querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    expect(boxes.map((box) => box.checked)).toEqual([true, false]);
    await press(boxes[0] as HTMLInputElement);
    await press(boxes[1] as HTMLInputElement);
    await press(byId("confirm-run"));
    await confirmPassword();
    await settle();
    expect(
      writes()
        .slice(-2)
        .map((call) => [call.method, call.path.split("/ai/")[1]]),
    ).toEqual([
      ["PUT", "keys/key-1/workspaces/w2"],
      ["DELETE", "keys/key-1/workspaces/w1"],
    ]);
    expect(plain(byId("ai-key-row"))).toContain("Acme Two");
    expect(plain(byId("ai-key-row"))).not.toContain("Acme One");
  });

  it("adds an organization key at the organization's address", async () => {
    const { writes } = await open();
    await press(byId("ai-key-add"));
    type(byId("ai-key-label") as HTMLInputElement, "Agency key");
    type(byId("ai-key-secret") as HTMLInputElement, "typed-provider-key-2");
    await press(byId("ai-key-save"));
    await confirmPassword();
    expect(writes().at(-1)?.path).toBe("/api/v1/organizations/o1/ai/keys");
  });
});

describe("choosing workspaces when a write does not go through", () => {
  it("takes away a workspace granted before a later grant failed", async () => {
    const grants = [() => noContent(), () => refusal("internal_error", 500)];
    const { writes } = await openChoice([], {
      "PUT keys/key-1/workspaces/w1": () => (grants.shift() as () => Response)(),
      "PUT keys/key-1/workspaces/w2": () => (grants.shift() as () => Response)(),
    });
    await press(boxes()[0] as HTMLElement);
    await press(boxes()[1] as HTMLElement);
    await press(byId("confirm-run"));
    grants.push(() => noContent());
    await press(boxes()[0] as HTMLElement);
    await press(byId("confirm-run"));
    await settle();
    expect(writes().slice(2).map(sent)).toEqual([
      ["PUT", "keys/key-1/workspaces/w2"],
      ["DELETE", "keys/key-1/workspaces/w1"],
    ]);
  });

  it("retries only the removal that failed", async () => {
    const answers = [() => refusal("internal_error", 500), () => noContent()];
    const { writes } = await openChoice(["w1", "w2"], {
      "DELETE keys/key-1/workspaces/w1": () => noContent(),
      "DELETE keys/key-1/workspaces/w2": () => (answers.shift() as () => Response)(),
    });
    await press(boxes()[0] as HTMLElement);
    await press(boxes()[1] as HTMLElement);
    await press(byId("confirm-run"));
    await press(byId("confirm-run"));
    await settle();
    expect(writes().map(sent)).toEqual([
      ["DELETE", "keys/key-1/workspaces/w1"],
      ["DELETE", "keys/key-1/workspaces/w2"],
      ["DELETE", "keys/key-1/workspaces/w2"],
    ]);
    expect(dialog()).toBeNull();
  });

  it("counts a removal the server no longer holds as done", async () => {
    await openChoice(["w1"], {
      "DELETE keys/key-1/workspaces/w1": () => refusal("not_found", 404),
    });
    await press(boxes()[0] as HTMLElement);
    await press(byId("confirm-run"));
    await settle();
    expect(dialog()).toBeNull();
  });
});

describe("choosing workspaces while it writes", () => {
  it("stays open, its choices held, while it writes", async () => {
    await openChoice([], { "PUT keys/key-1/workspaces/w1": () => new Promise<Response>(() => undefined) });
    await press(boxes()[0] as HTMLElement);
    await press(byId("confirm-run"));
    act(() => {
      dialog().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await settle();
    expect(dialog()).not.toBeNull();
    await press(boxes()[1] as HTMLElement);
    expect(boxes().map((box) => (box as HTMLInputElement).checked)).toEqual([true, false]);
  });
});

describe("model servers", () => {
  it("offers no Add server where servers cannot be added", async () => {
    await open({ canAdd: false, servers: [SERVER] });
    expect(all("ai-server-row")).toHaveLength(1);
    expect(byId("ai-server-add")).toBeNull();
  });

  it("adds a server after the password", async () => {
    const { writes } = await open();
    await press(byId("ai-server-add"));
    type(byId("ai-server-url") as HTMLInputElement, "https://llm.example.test/v1");
    expect(byId("ai-server-url").getAttribute("dir")).toBe("ltr");
    await press(byId("ai-server-save"));
    await confirmPassword();
    await settle();
    expect(writes().at(-1)?.body).toEqual({ base_url: "https://llm.example.test/v1" });
    expect(plain(byId("ai-server-row"))).toContain("https://llm.example.test/v1");
    expect(dialog()).toBeNull();
  });

  it("says an address is not allowed, with who can allow it", async () => {
    await open({
      writes: {
        "POST servers": () => refusal("validation_failed", 400, { reason: "address_not_allowed" }),
      },
    });
    await press(byId("ai-server-add"));
    type(byId("ai-server-url") as HTMLInputElement, "http://10.0.0.1:11434");
    await press(byId("ai-server-save"));
    expect(plain(dialog())).toContain("This address is not allowed.");
    expect(plain(dialog())).toContain(
      "An address on your own network works only if the person who runs Shoutory allowed it.",
    );
  });
});

describe("a model server's address that will not do", () => {
  it("is sent again once a refused one is corrected", async () => {
    const answers = [
      () => refusal("validation_failed", 400, { reason: "address_not_allowed" }),
      () => json({ data: { id: "server-new" } }, 201),
    ];
    const { writes } = await open({
      writes: { "POST servers": () => (answers.shift() as () => Response)() },
    });
    await press(byId("ai-server-add"));
    type(byId("ai-server-url") as HTMLInputElement, "http://10.0.0.1:11434");
    await press(byId("ai-server-save"));
    type(byId("ai-server-url") as HTMLInputElement, "https://llm.example.test/v1");
    expect(plain(dialog())).not.toContain("This address is not allowed.");
    await press(byId("ai-server-save"));
    await settle();
    expect(writes().map((call) => call.body)).toEqual([
      { base_url: "http://10.0.0.1:11434" },
      { base_url: "https://llm.example.test/v1" },
    ]);
    expect(dialog()).toBeNull();
  });

  it.each(["llm.example.test", "localhost:11434"])(
    "is named in our own words and not sent: %s",
    async (address) => {
      const { writes } = await open();
      await press(byId("ai-server-add"));
      type(byId("ai-server-url") as HTMLInputElement, address);
      await press(byId("ai-server-save"));
      expect(plain(dialog())).toContain("Enter the whole address, starting with https:// or http://.");
      expect(writes()).toEqual([]);
    },
  );
});

const reads = (calls: { method: string }[]) => calls.filter((call) => call.method === "GET").length;

describe("the servers as they are now", () => {
  it("are read again when Remove opens, so the keys it names are today's", async () => {
    const server = { ...LOCAL, keys: [] as { id: string; workspace_id: string | null; label: string }[] };
    await open({ servers: [server] });
    server.keys.push({ id: "key-new", workspace_id: null, label: "Saved since" });
    await press(byId("ai-server-remove"));
    await settle();
    expect([...dialog().querySelectorAll("li")].map(plain)).toEqual(["Saved since: organization key"]);
  });

  it("are read again when a refused add is closed", async () => {
    const { calls } = await open({
      writes: { "POST servers": () => refusal("conflict", 409) },
    });
    await press(byId("ai-server-add"));
    type(byId("ai-server-url") as HTMLInputElement, "https://llm.example.test/v1");
    await press(byId("ai-server-save"));
    const before = reads(calls);
    await press(byText(dialog(), "button", "Not now"));
    await settle();
    expect(reads(calls)).toBeGreaterThan(before);
  });
});

async function addRefused(code: string, status: number) {
  await open({ writes: { "POST servers": () => refusal(code, status) } });
  await press(byId("ai-server-add"));
  type(byId("ai-server-url") as HTMLInputElement, "https://llm.example.test/v1");
  await press(byId("ai-server-save"));
  return plain(dialog().querySelector('[role="alert"]'));
}

describe("the words of the organization's screen", () => {
  it("says the limit of servers and what makes room", async () => {
    const said = await addRefused("limit_reached", 409);
    expect(said).toContain("The limit is 20 servers");
    expect(said).toContain("Remove one to add another.");
  });

  it("says a server is already added", async () => {
    expect(await addRefused("conflict", 409)).toContain("This server is already added");
  });

  it("keeps the address of a removed server on its revoked row", async () => {
    const own = aiKey({ provider: "openai_compatible", server_id: LOCAL.id });
    await open({ keys: [own], servers: [{ ...LOCAL, keys: [] }] });
    await press(byId("ai-key-revoke"));
    await press(byId("confirm-run"));
    await confirmPassword();
    await settle();
    await press(byId("ai-server-remove"));
    await press(byId("confirm-run"));
    await settle();
    expect(all("ai-server-row")).toHaveLength(0);
    expect(plain(byId("ai-key-row"))).toContain(LOCAL.base_url);
    expect(plain(byId("ai-key-row"))).not.toContain("openai_compatible");
  });

  it("gives every button that is unavailable offline the same sentence", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await open({ keys: [aiKey()], servers: [SERVER] });
    const reasons = () =>
      [
        ...document.querySelectorAll(
          'main button[aria-disabled="true"], [role$="dialog"] button[aria-disabled="true"]',
        ),
      ]
        .map((button) => document.getElementById(button.getAttribute("aria-describedby") ?? ""))
        .map(plain);
    // Test, replace, choose and revoke on the row, and the server's removal.
    expect(reasons()).toEqual(Array(5).fill("You are offline. Nothing was changed."));
  });
});

describe("removing a model server", () => {
  it("names what stops before a server is removed, the workspaces' own keys included", async () => {
    const { writes } = await open({ servers: [SERVER] });
    await press(byId("ai-server-remove"));
    expect(plain(dialog())).toContain("2 keys use this server and will be revoked. You cannot undo this.");
    expect([...dialog().querySelectorAll("li")].map(plain)).toEqual([
      "Shared local: organization key",
      "Own local: Acme Two",
    ]);
    await press(byText(dialog(), "button", "Keep server"));
    expect(writes()).toEqual([]);
    await press(byId("ai-server-remove"));
    await press(byId("confirm-run"));
    await confirmPassword();
    await settle();
    expect(writes().at(-1)).toMatchObject({ method: "DELETE" });
    expect(main()).toContain("Server removed. Its keys are revoked.");
    expect(all("ai-server-row")).toHaveLength(0);
  });

  it("says so when no key uses the server", async () => {
    await open({ servers: [{ ...LOCAL, keys: [] }] });
    await press(byId("ai-server-remove"));
    expect(plain(dialog())).toContain("No key uses this server.");
  });
});
