import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AiSetup, aiKey, LOCAL, stubAi } from "../../../../test/support/ai-api";
import {
  byText,
  click,
  closeApp,
  confirmPassword,
  json,
  onPhone,
  openApp,
  optionTexts,
  pageOf,
  refusal,
  selectTrigger,
  settle,
  type,
  WORKSPACES,
} from "../../../../test/support/app";

// The "AI keys" section of the workspace's agent settings (UX 3.15).

const PERMITTED = (permissions: string[]) =>
  pageOf(
    WORKSPACES.map((workspace) =>
      workspace.id === "w1" ? { ...workspace, role: "editor", role_name: "Editor", permissions } : workspace,
    ),
  );
const AGENT_POLICIES = "/agent-policies";
const TYPED = "typed-provider-key-1";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  localStorage.clear();
  closeApp();
});

async function open(setup: AiSetup = {}, locale: "en" | "ar" = "en") {
  const stub = stubAi(setup);
  const opened = await openApp("/w/w1/settings/agents", locale);
  await settle();
  await settle();
  return { ...stub, ...opened };
}

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`) as HTMLElement;
const section = () => byId("ai-keys");
const dialog = () =>
  document.querySelector<HTMLElement>('[role="dialog"], [role="alertdialog"]') as HTMLElement;
const plain = (element: HTMLElement | null) => (element?.textContent ?? "").replace(/[\u2066-\u2069]/g, "");
const rows = () => [...document.querySelectorAll<HTMLElement>('[data-testid="ai-key-row"]')];
const row = () => rows()[0] as HTMLElement;
const field = (id: string) => byId(id) as HTMLInputElement;

async function press(element: HTMLElement) {
  click(element);
  await settle();
}

async function openAdd() {
  await press(byId("ai-key-add"));
  type(field("ai-key-label"), "Team key");
  type(field("ai-key-secret"), TYPED);
}

function pickProvider(name: string) {
  click(selectTrigger(dialog(), "Provider"));
  const found = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (option) => option.textContent === name,
  );
  click(found as HTMLElement);
}

// Every place the page could have kept a typed key.
function kept(secret: string, calls: { path: string }[]): string[] {
  const inputs = [...document.querySelectorAll("input")].map((input) => input.value);
  const places = {
    page: document.body.innerHTML,
    inputs: inputs.join(),
    address: window.location.href,
    session: JSON.stringify(sessionStorage),
    local: JSON.stringify(localStorage),
    urls: calls.map((call) => call.path).join(),
  };
  return Object.entries(places)
    .filter(([, text]) => text.includes(secret))
    .map(([name]) => name);
}

describe("who finds the section", () => {
  it("shows it to whoever holds settings.manage and not developers.manage, with its navigation link", async () => {
    const { calls, fetchStub, host } = await open({ api: { workspaces: PERMITTED(["settings.manage"]) } });
    expect(byId("tab-agents")).not.toBeNull();
    expect(plain(section())).toContain("No AI keys yet.");
    expect(byId("ai-key-add")).not.toBeNull();
    expect(host.textContent).not.toContain("manage developer settings");
    expect(fetchStub.mock.calls.filter(([path]) => path.includes(AGENT_POLICIES))).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it("tells a holder of developers.manage alone who may change keys, and reads none", async () => {
    const { calls } = await open({ api: { workspaces: PERMITTED(["developers.manage"]) } });
    expect(plain(section())).toContain("Only people who manage settings can add or change AI keys.");
    expect(byId("ai-key-add")).toBeNull();
    expect(calls).toEqual([]);
  });
});

describe("who added a key", () => {
  it.each([
    ["Sara Adder", "Sara Adder"],
    [null, "A member who has left"],
  ])("is said on its row: %s", async (added_by, words) => {
    await open({ keys: [aiKey({ added_by })] });
    expect(plain(section())).toContain("Added by");
    expect(plain(row())).toContain(words);
  });
});

describe("the keys of a workspace", () => {
  it("says what to do while there is none", async () => {
    await open();
    expect(plain(section())).toContain(
      "No AI keys yet. Add your provider key to use AI features in this workspace.",
    );
    expect(byId("ai-key-add").textContent).toBe("Add key");
  });

  it("shows a key as a card on a phone, with its actions", async () => {
    onPhone();
    await open({ keys: [aiKey()] });
    expect(section().querySelector("table")).toBeNull();
    expect(row().tagName).toBe("LI");
    expect(plain(row())).toContain("Main key");
    expect(row().querySelector('[data-testid="ai-key-revoke"]')).not.toBeNull();
  });

  it("shows a key by its label, provider and last four characters, read left to right", async () => {
    await open({ keys: [aiKey()] });
    expect(plain(row())).toContain("Main key");
    expect(plain(row())).toContain("OpenAI");
    expect(row().querySelector('code[dir="ltr"]')?.textContent).toContain("ey-1");
  });

  it.each([
    ["openai", "https://developers.openai.com/api/docs/guides/your-data"],
    ["anthropic", "https://platform.claude.com/docs/en/manage-claude/api-and-data-retention"],
    ["groq", "https://console.groq.com/docs/your-data"],
    ["deepseek", "https://cdn.deepseek.com/policies/en-US/deepseek-open-platform-terms-of-service.html"],
  ])("links the row of a %s key to that provider's data terms", async (provider, href) => {
    await open({ keys: [aiKey({ provider })] });
    const link = row().querySelector("a");
    expect(link?.getAttribute("href")).toBe(href);
    expect(link?.getAttribute("rel")).toContain("noreferrer");
  });

  it("names a server by its address and links no terms for it", async () => {
    await open({ keys: [aiKey({ provider: "openai_compatible", server_id: LOCAL.id })], servers: [LOCAL] });
    expect(plain(row())).toContain(LOCAL.base_url);
    expect(row().querySelector("a")).toBeNull();
  });

  it("says of an organization key only which provider it is for", async () => {
    await open({ organizationProviders: ["anthropic", "openai_compatible"] });
    const lines = [...document.querySelectorAll<HTMLElement>('[data-testid="ai-org-serves"]')].map(plain);
    expect(lines).toEqual([
      "An organization key for Anthropic serves this workspace",
      "An organization key for an OpenAI-compatible server serves this workspace",
    ]);
  });
});

describe("the line about an organization key", () => {
  it("says it under the heading of the keys, above what the list holds", async () => {
    await open({ organizationProviders: ["anthropic"] });
    const section = byId("ai-keys");
    const heading = section.querySelector("h2") as HTMLElement;
    const line = byId("ai-org-serves");
    const after = Node.DOCUMENT_POSITION_FOLLOWING;
    expect(heading.compareDocumentPosition(line) & after).not.toBe(0);
    const held = section.querySelector("table") ?? section.querySelector("p.text-text-muted");
    expect(line.compareDocumentPosition(held as HTMLElement) & after).not.toBe(0);
  });

  it("shows a failed read as an error, never as no keys", async () => {
    await open({ read: () => refusal("internal_error", 500) });
    expect(section().querySelector('[role="alert"]')).not.toBeNull();
    expect(plain(section())).not.toContain("No AI keys yet");
  });
});

describe("what Add key offers", () => {
  it("leaves out a provider and a server that already have a live key", async () => {
    const taken = [
      aiKey(),
      aiKey({ id: "key-2", provider: "openai_compatible", server_id: LOCAL.id, label: "Local" }),
    ];
    await open({
      keys: taken,
      servers: [LOCAL, { id: "server-2", base_url: "https://llm.example.test/v1" }],
    });
    await press(byId("ai-key-add"));
    click(selectTrigger(dialog(), "Provider"));
    expect(optionTexts()).toEqual(["Anthropic", "Groq", "DeepSeek", "https://llm.example.test/v1"]);
  });

  it("is absent when every provider and server has one", async () => {
    const keys = ["openai", "anthropic", "groq", "deepseek"].map((provider, at) =>
      aiKey({ id: `key-${at}`, provider }),
    );
    keys.push(aiKey({ id: "key-s", provider: "openai_compatible", server_id: LOCAL.id }));
    await open({ keys, servers: [LOCAL] });
    expect(rows()).toHaveLength(5);
    expect(byId("ai-key-add")).toBeNull();
  });
});

describe("adding a key", () => {
  it("saves after the password, reads Saved, not tested, and keeps the typed key nowhere", async () => {
    const { calls, writes, fetchStub } = await open();
    await openAdd();
    expect(field("ai-key-secret").type).toBe("password");
    expect(field("ai-key-secret").dir).toBe("ltr");
    await press(byId("ai-key-save"));
    await confirmPassword();
    await settle();
    expect(writes().at(-1)).toMatchObject({
      method: "POST",
      body: { provider: "openai", label: "Team key", key: TYPED },
    });
    expect(plain(row())).toContain("Saved, not tested");
    expect(plain(row())).not.toContain("Key works.");
    expect(dialog()).toBeNull();
    expect(kept(TYPED, calls)).toEqual([]);
    expect(fetchStub.mock.calls.filter(([path]) => path.includes(TYPED))).toEqual([]);
  });

  it("sends a server with its key", async () => {
    const { writes } = await open({ servers: [LOCAL] });
    await openAdd();
    pickProvider(LOCAL.base_url);
    await press(byId("ai-key-save"));
    await confirmPassword();
    expect(writes().at(-1)?.body).toEqual({
      provider: "openai_compatible",
      server_id: LOCAL.id,
      label: "Team key",
      key: TYPED,
    });
  });

  it("says a key works only after the test has answered, and is busy until then", async () => {
    let answer: (response: Response) => void = () => undefined;
    const { writes } = await open({ test: () => new Promise<Response>((done) => (answer = done)) });
    await openAdd();
    await press(byId("ai-key-dialog-test"));
    expect(byId("ai-key-dialog-test").getAttribute("aria-busy")).toBe("true");
    expect(plain(dialog())).toContain("Testing the key…");
    expect(plain(dialog())).not.toContain("Key works.");
    await act(async () => answer(json({ data: { verdict: "ok" } })));
    await settle();
    expect(plain(dialog())).toContain("Key works.");
    expect(writes()).toEqual([expect.objectContaining({ body: { provider: "openai", key: TYPED } })]);
    await press(byId("ai-key-save"));
    await confirmPassword();
    await settle();
    expect(plain(row())).toContain("Key works.");
    expect(plain(row())).not.toContain("Saved, not tested");
  });
});

describe("the verdict of a test", () => {
  it.each([
    ["the key", () => type(field("ai-key-secret"), `${TYPED}x`)],
    ["the provider", () => pickProvider("Anthropic")],
  ])("drops an earlier verdict when %s changes", async (_what, change) => {
    await open();
    await openAdd();
    await press(byId("ai-key-dialog-test"));
    expect(plain(dialog())).toContain("Key works.");
    change();
    await settle();
    expect(plain(dialog())).not.toContain("Key works.");
  });

  it("ignores the answer for a key that was changed while it was tested", async () => {
    let answer: (response: Response) => void = () => undefined;
    await open({ test: () => new Promise<Response>((done) => (answer = done)) });
    await openAdd();
    await press(byId("ai-key-dialog-test"));
    type(field("ai-key-secret"), `${TYPED}x`);
    await act(async () => answer(json({ data: { verdict: "ok" } })));
    await settle();
    expect(plain(dialog())).not.toContain("Key works.");
  });

  it.each([
    ["rejected_key", "OpenAI refused this key. Check that you copied all of it."],
    ["unreachable", "We could not reach OpenAI. Check the address and try again."],
    ["blocked_address", "This address is not allowed."],
    ["redirect", "OpenAI sent us to another address, and we do not follow it. Use the final address."],
    ["rate_limited", "Too many tests. Try again in a minute."],
    [
      "bad_answer",
      "We could not read the answer from OpenAI. Check that the address is an OpenAI-compatible API.",
    ],
  ])("puts the verdict %s in words", async (verdict, words) => {
    await open({ test: () => json({ data: { verdict } }) });
    await openAdd();
    await press(byId("ai-key-dialog-test"));
    expect(plain(byId("ai-key-verdict"))).toBe(words);
  });

  it("says when to try again after too many tests", async () => {
    await open({ test: () => refusal("too_many_requests", 429) });
    await openAdd();
    await press(byId("ai-key-dialog-test"));
    expect(plain(dialog())).toContain("Too many tests. Try again in a minute.");
  });
});

describe("a key that is not sent or not answered", () => {
  it.each(["ai-key-dialog-test", "ai-key-save"])(
    "refuses a key that cannot be sent at %s, and sends nothing",
    async (button) => {
      const { writes } = await open();
      await openAdd();
      type(field("ai-key-secret"), "typed-kéy-with-an-accent");
      await press(byId(button));
      expect(plain(dialog())).toContain("This key has a character that cannot be sent. Copy it again.");
      expect(writes()).toEqual([]);
    },
  );

  it("saves a key that was refused here and then corrected", async () => {
    const { writes } = await open();
    await openAdd();
    type(field("ai-key-secret"), "typed-kéy-with-an-accent");
    await press(byId("ai-key-save"));
    type(field("ai-key-secret"), TYPED);
    await press(byId("ai-key-save"));
    await confirmPassword();
    await settle();
    expect(writes().at(-1)?.body).toMatchObject({ key: TYPED });
    expect(dialog()).toBeNull();
  });

  it("says it could not confirm a save whose answer was lost", async () => {
    await open({ writes: { "POST keys": () => Promise.reject(new TypeError("network")) } });
    await openAdd();
    await press(byId("ai-key-save"));
    expect(plain(dialog())).toContain("We could not confirm whether this was done");
  });

  it("sends nothing while the browser is offline, and says so", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const { writes } = await open();
    await openAdd();
    await press(byId("ai-key-save"));
    expect(plain(dialog())).toContain("You are offline. Nothing was changed.");
    expect(writes()).toEqual([]);
  });
});

describe("a saved key", () => {
  it("is tested by its id alone", async () => {
    const { writes } = await open({ keys: [aiKey()] });
    await press(byId("ai-key-test"));
    expect(writes()).toEqual([expect.objectContaining({ body: { key_id: "key-1" } })]);
    expect(plain(row())).toContain("Key works.");
  });

  it("is replaced from an empty field, and loses its earlier verdict", async () => {
    const { calls, writes } = await open({ keys: [aiKey()] });
    await press(byId("ai-key-test"));
    await press(byId("ai-key-replace"));
    expect(field("ai-key-secret").value).toBe("");
    type(field("ai-key-secret"), TYPED);
    await press(byId("ai-key-save"));
    await confirmPassword();
    await settle();
    expect(writes().at(-1)).toMatchObject({ method: "PUT", body: { key: TYPED } });
    expect(writes().at(-1)?.path).toContain("/ai/keys/key-1");
    expect(plain(row())).toContain("Saved, not tested");
    expect(plain(row())).not.toContain("Key works.");
    expect(kept(TYPED, calls)).toEqual([]);
    // The row is drawn again, so the focus is put somewhere a keyboard can go on from.
    expect(section().contains(document.activeElement)).toBe(true);
  });

  it("says what revoking stops, and keeps the key when asked to", async () => {
    const { writes } = await open({ keys: [aiKey()] });
    await press(byId("ai-key-revoke"));
    expect(plain(dialog())).toContain(
      "We erase this key, and AI actions that use it stop. You cannot undo this.",
    );
    await press(byText(dialog(), "button", "Keep key"));
    expect(writes()).toEqual([]);
    expect(dialog()).toBeNull();
  });

  it("reads Revoked after it was revoked, and offers nothing", async () => {
    const { writes } = await open({ keys: [aiKey()] });
    await press(byId("ai-key-revoke"));
    await press(byId("confirm-run"));
    await confirmPassword();
    await settle();
    expect(writes().at(-1)).toMatchObject({ method: "DELETE" });
    expect(plain(row())).toContain("Revoked");
    expect(row().querySelectorAll("button, a")).toHaveLength(0);
    expect(byId("ai-key-add")).not.toBeNull();
  });
});

const LATER = "2026-12-30T11:00:00.000Z";
const LATEST = "2026-12-30T12:00:00.000Z";

/** A workspace whose list is read from `held`, so that a test changes a key behind the screen's back. */
function behind(answers: (() => Response)[] = []) {
  const held = { at: "2026-12-01T10:00:00.000Z" };
  const read = () =>
    json({ data: { keys: [aiKey({ updated_at: held.at })], organization_providers: [], servers: [] } });
  const setup: AiSetup = {
    read,
    test: () => (answers.shift() ?? (() => json({ data: { verdict: "ok" } })))(),
    writes: {
      "PUT keys/key-1": () => {
        held.at = LATER;
        return new Response(null, { status: 204 });
      },
      "POST keys": () => json({ data: { id: "key-2" } }, 201),
    },
  };
  return { held, setup };
}

async function replaceTested() {
  await press(byId("ai-key-replace"));
  type(field("ai-key-secret"), TYPED);
  await press(byId("ai-key-dialog-test"));
  await press(byId("ai-key-save"));
  await settle();
}

/** Saves a second key, after which the list is read again. */
async function readAgain() {
  await openAdd();
  await press(byId("ai-key-save"));
  await settle();
}

describe("a verdict belongs to one version of a key", () => {
  it.each(["a test on its row", "a save it was tested for"])(
    "goes when the key has changed since: %s",
    async (how) => {
      const { held, setup } = behind();
      await open(setup);
      if (how === "a test on its row") await press(byId("ai-key-test"));
      else await replaceTested();
      expect(plain(row())).toContain("Key works.");
      held.at = LATEST;
      await readAgain();
      expect(plain(row())).not.toContain("Key works.");
    },
  );

  it("is not said beside a test that failed", async () => {
    const answers = [() => json({ data: { verdict: "ok" } }), () => refusal("internal_error", 500)];
    await open(behind(answers).setup);
    await replaceTested();
    expect(plain(row())).toContain("Key works.");
    await press(byId("ai-key-test"));
    expect(row().querySelector('[role="alert"]')).not.toBeNull();
    expect(plain(row())).not.toContain("Key works.");
  });
});

const reads = (calls: { method: string }[]) => calls.filter((call) => call.method === "GET").length;
const gone = () => refusal("not_found", 404);
const lost = () => Promise.reject(new TypeError("network"));

describe("the list after a write that did not go through", () => {
  it.each([
    ["a refused replace", "ai-key-replace", "PUT keys/key-1", gone],
    ["a revoke whose answer was lost", "ai-key-revoke", "DELETE keys/key-1", lost],
  ])("is read again when its dialog closes: %s", async (_what, opener, write, answer) => {
    const { calls } = await open({ keys: [aiKey()], writes: { [write]: answer } });
    await press(byId(opener));
    if (opener === "ai-key-replace") {
      type(field("ai-key-secret"), TYPED);
      await press(byId("ai-key-save"));
    } else await press(byId("confirm-run"));
    const before = reads(calls);
    await press(byText(dialog(), "button", opener === "ai-key-replace" ? "Not now" : "Keep key"));
    await settle();
    expect(reads(calls)).toBe(before + 1);
  });

  it("is read again when a row's test finds no such key", async () => {
    const { calls } = await open({ keys: [aiKey()], test: gone });
    const before = reads(calls);
    await press(byId("ai-key-test"));
    await settle();
    expect(reads(calls)).toBe(before + 1);
  });
});

const OFFLINE = "You are offline. Nothing was changed.";
/** What each unavailable button under `scope` is described by. */
const reasonsIn = (scope: HTMLElement) =>
  [...scope.querySelectorAll('button[aria-disabled="true"]')].map((button) => [
    plain(button as HTMLElement),
    plain(document.getElementById(button.getAttribute("aria-describedby") ?? "")),
  ]);

describe("what the section says", () => {
  it.each([
    ["while it loads", () => new Promise<Response>(() => undefined) as unknown as Response],
    ["after a failed read", () => refusal("internal_error", 500)],
  ])("keeps its heading %s", async (_when, read) => {
    await open({ read });
    expect([...section().querySelectorAll("h2")].map(plain)).toEqual(["AI keys"]);
  });

  it.each(["ai-key-test", "ai-key-dialog-test"])(
    "says to test again when the test's answer is lost: %s",
    async (button) => {
      await open({ keys: button === "ai-key-test" ? [aiKey()] : [], test: lost });
      if (button === "ai-key-dialog-test") await openAdd();
      await press(byId(button));
      const within = button === "ai-key-test" ? section() : dialog();
      const said = plain(within.querySelector<HTMLElement>('[role="alert"]'));
      expect(said).toContain("Test the key again.");
      expect(said).not.toContain("Reload");
    },
  );

  it("gives every button that is unavailable offline the same sentence", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await open({ keys: [aiKey()] });
    const rowReasons = reasonsIn(section());
    expect(rowReasons).toHaveLength(3);
    expect(rowReasons.filter(([, reason]) => reason !== OFFLINE)).toEqual([]);
    await press(byId("ai-key-replace"));
    expect(reasonsIn(section())).toEqual(rowReasons);
  });

  it("says why the dialog's buttons are unavailable offline", async () => {
    await open({ keys: [aiKey({ provider: "anthropic" })] });
    await openAdd();
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    act(() => {
      window.dispatchEvent(new Event("offline"));
    });
    const reasons = reasonsIn(dialog());
    expect(reasons.map(([name]) => name)).toEqual(["Save key", "Test key"]);
    expect(reasons.filter(([, reason]) => reason !== OFFLINE)).toEqual([]);
  });
});

describe("in Arabic", () => {
  it("says the empty state and a verdict in Arabic", async () => {
    await open({}, "ar");
    expect(plain(section())).toContain("لا مفاتيح للذكاء الاصطناعي بعد.");
    await press(byId("ai-key-add"));
    type(field("ai-key-label"), "مفتاح الفريق");
    type(field("ai-key-secret"), TYPED);
    await press(byId("ai-key-dialog-test"));
    expect(plain(byId("ai-key-verdict"))).toBe("المفتاح يعمل.");
  });
});
