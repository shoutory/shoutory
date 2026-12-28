import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  click,
  closeApp,
  confirmPassword,
  json,
  openApp,
  pageOf,
  press,
  refusal,
  roleOf,
  settle,
  stubApi,
  type,
  WORKSPACES,
} from "../../../../test/support/app";
import type { ApiKeyRow } from "./api-keys-data";

// The key screens: the list shows a prefix and never anything usable, a key is shown once after a step-up and is gone
// from the page and from storage when the dialog closes, and the dialog cannot be dismissed before it is saved.
const SECRET = "shy_ABCDEFGHIJKLMNOP_secretsecretsecretsecretsecretsecretsecretsecretXXXXXX";
const row = (change: Partial<ApiKeyRow> = {}): ApiKeyRow => ({
  id: "key-1",
  public_id: "ABCDEFGHIJKLMNOP",
  name: "Zapier",
  scopes: ["posts:read", "posts:create"],
  workspace_count: 1,
  expires_at: "2099-01-01T00:00:00.000Z",
  never_expires_reason: null,
  last_used_at: null,
  revoked_at: null,
  created_at: "2026-01-01T00:00:00.000Z",
  creator_id: "u1",
  creator_name: "Dana",
  ...change,
});

interface Setup {
  rows?: () => ApiKeyRow[];
  create?: () => Response;
  role?: string;
  workspaces?: () => Response;
  /** What the server says of the step-up it wants. */
  stepUp?: Record<string, string>;
}
type Call = { method: string; path: string; body: unknown };

const roleRows = (origins: string[]) =>
  WORKSPACES.map((one) => (one.id === "w1" ? { ...one, app_approval_origins: origins } : one));

function stubKeys(setup: Setup = {}) {
  let verified = false;
  const calls: Call[] = [];
  stubApi({
    workspaces: setup.workspaces ?? roleOf(setup.role ?? "owner"),
    verifyPassword: () => {
      verified = true;
      return json({ status: true });
    },
  });
  const inner = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      const { pathname } = new URL(path, "http://same-origin.invalid");
      const method = init?.method ?? "GET";
      const keyed = pathname.includes("/api-keys");
      if (!keyed) return inner(path, init);
      calls.push({ method, path: pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (method === "GET") {
        const data = (setup.rows ?? (() => []))();
        return Promise.resolve(json({ data, meta: { next_cursor: null } }));
      }
      if (method === "POST") {
        if (!verified) {
          const details = setup.stepUp ?? { method: "password" };
          return Promise.resolve(refusal("step_up_required", 403, details));
        }
        return Promise.resolve(
          (
            setup.create ??
            (() => json({ data: { id: "key-new", key: SECRET, public_id: "ABCDEFGHIJKLMNOP" } }, 201))
          )(),
        );
      }
      return Promise.resolve(json({ data: null }));
    }),
  );
  return calls;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  Reflect.deleteProperty(navigator, "clipboard");
  closeApp();
});

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"], [role="alertdialog"]');
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`) as HTMLElement;
const open = () => openApp("/w/w1/settings/api-keys");

async function makeKey() {
  click(byId("key-new"));
  await settle();
  type(document.querySelector<HTMLInputElement>('[data-testid="key-name"]') as HTMLInputElement, "CI deploy");
  click(byId("key-create"));
  await confirmPassword();
  await settle();
}

const showKey = async () => {
  click(byId("key-show"));
  await settle();
};

describe("a person with no password to confirm with", () => {
  const press = async (details: Record<string, string>, locale: "en" | "ar") => {
    stubKeys({ stepUp: details });
    await openApp("/w/w1/settings/api-keys", locale);
    click(byId("key-new"));
    await settle();
    type(document.querySelector<HTMLInputElement>('[data-testid="key-name"]') as HTMLInputElement, "CI");
    click(byId("key-create"));
    await settle();
    return dialog()?.textContent ?? "";
  };
  const asked = () => document.querySelector('input[type="password"]');

  it.each([
    ["en", "You have no password yet. Set one to confirm this."],
    ["ar", "ليست لديك كلمة مرور بعد. عيّن واحدة لتأكيد هذا الإجراء."],
  ] as const)(
    "is told in %s to set one, with the way there and no password dialog",
    async (locale, words) => {
      const text = await press({ method: "none" }, locale);
      expect(text).toContain(words);
      expect(text).not.toContain("Your password was not confirmed");
      expect(dialog()?.querySelector('a[href="/forgot"]')).not.toBeNull();
      expect(asked()).toBeNull();
    },
  );

  it.each([
    [
      "en",
      "You sign in through your company, so there is no password here to confirm with. Ask an Owner who signs in with a password to do this.",
    ],
    [
      "ar",
      "تسجّل الدخول عبر شركتك، فلا توجد كلمة مرور هنا للتأكيد بها. اطلب من مالك يدخل بكلمة مرور أن ينفّذ هذا الإجراء.",
    ],
  ] as const)("who signs in through the company is told so in %s, with no link", async (locale, words) => {
    const text = await press({ method: "none", reset: "sso" }, locale);
    expect(text).toContain(words);
    expect(dialog()?.querySelector('a[href="/forgot"]')).toBeNull();
    expect(asked()).toBeNull();
  });
});

describe("the new key stays hidden until it is shown", () => {
  const copied: string[] = [];
  const clipboard = (writeText: (text: string) => Promise<void>) =>
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const shownText = () => byId("key-secret").textContent ?? "";

  it("is masked, copies whole while masked, and Show and Hide change what is read", async () => {
    stubKeys();
    copied.length = 0;
    clipboard(async (text) => void copied.push(text));
    await open();
    await makeKey();
    expect(shownText()).not.toContain("secretsecret");
    click(byId("key-copy"));
    await settle();
    expect(copied).toEqual([SECRET]);
    expect(shownText()).not.toContain("secretsecret");
    await showKey();
    expect(shownText()).toBe(SECRET);
    await showKey();
    expect(shownText()).not.toContain("secretsecret");
  });
});

describe("the list of keys", () => {
  it("shows a prefix, the state, the creator and the expiry, and never a secret", async () => {
    stubKeys({
      rows: () => [
        row(),
        row({ id: "key-2", name: "Old", revoked_at: "2026-02-01T00:00:00.000Z", creator_name: null }),
        row({
          id: "key-3",
          name: "Forever",
          expires_at: null,
          never_expires_reason: "Runs the nightly import",
        }),
      ],
    });
    const { host } = await open();
    const rows = [...host.querySelectorAll('[data-testid="key-row"]')];
    expect(rows.map((r) => r.getAttribute("data-state"))).toEqual(["active", "revoked", "active"]);
    expect(rows[0]?.textContent).toContain("shy_ABCDEF");
    expect(rows[0]?.textContent).not.toContain("ABCDEFGHIJKLMNOP");
    expect(rows[0]?.textContent).toContain("Read posts, Create posts");
    expect(rows[1]?.textContent).toContain("A member who has left");
    expect(rows[2]?.textContent).toContain("Runs the nightly import");
    expect(rows[1]?.querySelector("button")).toBeNull();
  });

  it("writes the workspace count in the digits the person chose", async () => {
    localStorage.setItem("shoutory.digits", "arab");
    stubKeys({ rows: () => [row({ workspace_count: 3 })] });
    const { host } = await open();
    const cells = [...host.querySelectorAll('[data-testid="key-row"] td')].map((cell) => cell.textContent);
    expect(cells).toContain("٣");
    localStorage.removeItem("shoutory.digits");
  });

  it("says there are no keys yet and shows the first request with a placeholder", async () => {
    stubKeys();
    const { host } = await open();
    expect(host.textContent).toContain("No API keys yet");
    expect(byId("key-first-call").textContent).toContain("Bearer YOUR_KEY");
  });

  it("tells a role without the permission to ask an owner, and reads no keys", async () => {
    const calls = stubKeys({ role: "editor" });
    const { host } = await open();
    expect(host.textContent).toContain("You need the permission to manage API keys");
    expect(calls).toEqual([]);
  });
});

describe("creating a key", () => {
  it("asks for the step-up, sends the choices once, and shows the key with the Done button held back", async () => {
    const calls = stubKeys();
    await open();
    await makeKey();
    const post = calls.filter((c) => c.method === "POST");
    expect(post).toHaveLength(2);
    expect(post[1]?.path).toBe("/api/v1/organizations/o1/api-keys");
    expect(post[1]?.body).toMatchObject({ name: "CI deploy", scopes: ["posts:read"], workspace_ids: ["w1"] });
    await showKey();
    expect(byId("key-secret").textContent).toBe(SECRET);
    expect(byId("key-done").getAttribute("aria-disabled")).toBe("true");
  });

  it("starts with the right to decide approvals unticked, and names the daily limit once a writing scope is ticked", async () => {
    stubKeys();
    await open();
    click(byId("key-new"));
    await settle();
    const box = (scope: string) =>
      document.querySelector<HTMLInputElement>(
        `[data-testid="key-scope-${scope}"] input`,
      ) as HTMLInputElement;
    expect(box("approvals:decide").checked).toBe(false);
    expect(document.querySelector('[data-testid="key-limit"]')).toBeNull();
    // Deleting is not writing: a key that only deletes publishes nothing.
    click(box("posts:delete"));
    await settle();
    expect(box("posts:delete").checked).toBe(true);
    expect(document.querySelector('[data-testid="key-limit"]')).toBeNull();
    click(box("posts:schedule"));
    await settle();
    expect(byId("key-limit").textContent).toContain("up to 3 posts a day");
  });
});

describe("what a new key's posts wait for", () => {
  it.each([
    ["none", [], [], true],
    ["every way", ["api", "mcp", "cli"], ["Posts from this key wait for approval first in Acme One."], false],
    [
      "one way",
      ["mcp"],
      [
        "In Acme One, posts this key sends through an AI assistant wait for approval first. Through the API and the command line they do not.",
      ],
      true,
    ],
  ])("says per way of sending which posts of the key wait: %s", async (_name, origins, said, directly) => {
    stubKeys({ workspaces: pageOf(roleRows(origins)) });
    await open();
    click(byId("key-new"));
    await settle();
    click(document.querySelector('[data-testid="key-scope-posts:schedule"] input') as HTMLInputElement);
    await settle();
    const text = dialog()?.textContent?.replace(/[\u2066-\u2069]/g, "") ?? "";
    for (const words of said) expect(text).toContain(words);
    if (said.length === 0) expect(text).not.toContain("wait for approval first");
    expect(byId("key-limit") !== null).toBe(directly);
  });
});

describe("a key that could not be created", () => {
  it("answers a failed create in words, with no key shown and the form still open", async () => {
    stubKeys({ create: () => refusal("server_error", 500) });
    await open();
    await makeKey();
    expect(document.querySelector('[data-testid="key-secret"]')).toBeNull();
    expect(dialog()?.querySelector('[role="alert"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="key-name"]')).not.toBeNull();
  });

  it("says a key whose answer is lost may have been made, and reads the list again", async () => {
    const calls = stubKeys({ create: () => refusal("internal_error", 500) });
    await open();
    await makeKey();
    expect(dialog()?.textContent).toContain("The key may have been made");
    expect(dialog()?.textContent).toContain("check the list and revoke it");
    expect(calls.filter((one) => one.method === "GET")).toHaveLength(2);
  });

  it("refuses an empty name before any call", async () => {
    const calls = stubKeys();
    await open();
    click(byId("key-new"));
    await settle();
    click(byId("key-create"));
    await settle();
    expect(byId("key-invalid")).not.toBeNull();
    expect(calls.filter((c) => c.method === "POST")).toEqual([]);
  });
});

describe("the key shown once", () => {
  it("cannot be closed by Escape or by Done before the box is ticked", async () => {
    stubKeys();
    await open();
    await makeKey();
    await showKey();
    press(dialog() as HTMLElement, "Escape");
    await settle();
    expect(byId("key-secret").textContent).toBe(SECRET);
    click(byId("key-done"));
    await settle();
    expect(byId("key-secret").textContent).toBe(SECRET);
  });

  it("leaves the key in no page text and no storage once the dialog is closed", async () => {
    const calls = stubKeys();
    await open();
    await makeKey();
    click(byId("key-saved").querySelector("input") as HTMLElement);
    click(byId("key-done"));
    await settle();
    expect(dialog()).toBeNull();
    expect(document.body.textContent).not.toContain("secretsecret");
    expect(JSON.stringify({ ...localStorage })).not.toContain("secretsecret");
    expect(JSON.stringify({ ...sessionStorage })).not.toContain("secretsecret");
    expect(calls.filter((c) => c.method === "GET")).toHaveLength(2);
  });

  it("says so when the key could not be copied, and keeps it on screen to copy by hand", async () => {
    stubKeys();
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: () => Promise.reject(new Error("denied")) },
    });
    await open();
    await makeKey();
    click(byId("key-copy"));
    await settle();
    expect(byId("key-copy-state").textContent).toContain("could not be copied");
    expect(byId("key-secret").textContent).toBe(SECRET);
  });
});

describe("the scopes of a key in a row", () => {
  it.each([
    ["en", ", ", "،"],
    ["ar", "،", ", "],
  ] as const)("are joined with the list separator of %s", async (locale, wanted, unwanted) => {
    stubKeys({ rows: () => [row({ scopes: ["posts:read", "posts:create", "channels:read"] })] });
    const { host } = await openApp("/w/w1/settings/api-keys", locale);
    const cell = host.querySelector('[data-testid="key-row"]')?.children[2]?.textContent ?? "";
    expect(cell).toContain(wanted);
    expect(cell).not.toContain(unwanted);
  });
});

describe("revoking a key", () => {
  it("says what stops, asks once, and reads the list again", async () => {
    const calls = stubKeys({ rows: () => [row()] });
    await open();
    click(byId("key-revoke-key-1"));
    await settle();
    expect(dialog()?.textContent).toContain("Calls with this key fail from now on");
    expect(dialog()?.getAttribute("role")).toBe("dialog");
    await act(async () => byId("confirm-run").click());
    await settle();
    expect(calls.filter((c) => c.method === "DELETE")).toEqual([
      { method: "DELETE", path: "/api/v1/api-keys/key-1", body: undefined },
    ]);
    expect(calls.filter((c) => c.method === "GET")).toHaveLength(2);
  });

  it("shows the workspace count of each key and warns of every workspace only when there are several", async () => {
    stubKeys({ rows: () => [row(), row({ id: "key-2", name: "Wide", workspace_count: 3 })] });
    const { host } = await open();
    const rows = [...host.querySelectorAll('[data-testid="key-row"]')];
    expect(rows.map((r) => r.querySelector('[data-testid="key-workspaces"]')?.textContent)).toEqual([
      "1",
      "3",
    ]);
    click(byId("key-revoke-key-1"));
    await settle();
    expect(dialog()?.textContent).not.toContain("in all its workspaces");
    press(dialog() as HTMLElement, "Escape");
    await settle();
    click(byId("key-revoke-key-2"));
    await settle();
    expect(dialog()?.textContent).toContain("stops working in all its workspaces");
  });
});
