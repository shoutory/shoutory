import { afterEach, describe, expect, it, vi } from "vitest";
import {
  click,
  closeApp,
  json,
  openApp,
  refusal,
  roleOf,
  settle,
  stubApi,
} from "../../../../test/support/app";

// Changing what a connected app may do: the dialog starts from what it holds, says what a removal stops before it is
// saved, and sends both the new set and the one the person saw.
const grant = (change: Record<string, unknown> = {}) => ({
  id: "g1",
  workspace_id: "w1",
  workspace_name: "Acme One",
  user_id: "u1",
  user_name: "Person Sample",
  scopes: ["offline_access", "posts:read", "posts:schedule"],
  granted_at: "2026-12-01T10:00:00.000Z",
  last_used_at: null,
  delete_not_live: false,
  ...change,
});

function stub(setup: { grant?: Record<string, unknown>; patch?: () => Response; others?: boolean } = {}) {
  stubApi({ workspaces: roleOf("owner") });
  const sent: unknown[] = [];
  const inner = globalThis.fetch;
  const app = {
    client_id: "a1",
    name: "Terminal",
    publisher_host: null,
    verified: false,
    grants: [grant(setup.grant)],
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      const { pathname, search } = new URL(path, "http://same-origin.invalid");
      if (!pathname.startsWith("/api/me/connected-apps")) return inner(path, init);
      if (init?.method === "PATCH") {
        sent.push(JSON.parse(String(init.body)));
        return setup.patch?.() ?? json({ data: { scopes: ["posts:read"] } });
      }
      if (init?.method === "DELETE") return json({ data: null });
      const rows = search.includes("scope=workspace") === (setup.others ?? false) ? [app] : [];
      return json({ data: rows, meta: { next_cursor: null } });
    }),
  );
  return sent;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  closeApp();
});

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const press = async (id: string) => {
  click(byId(id) as HTMLElement);
  await settle();
};
const box = (scope: string) => byId(`grant-scope-${scope}`)?.querySelector("input") as HTMLInputElement;
const toggle = async (scope: string) => {
  click(box(scope));
  await settle();
};
const dialog = () => document.querySelector('[role="dialog"]')?.textContent ?? "";
const open = async (locale: "en" | "ar" = "en") => {
  await openApp("/account/connected-apps", locale);
  await press("grant-edit-g1");
};

describe("editing an app's permissions", () => {
  it("starts from what the app holds and sends the new set with the one seen", async () => {
    const sent = stub();
    await open();
    expect([box("posts:read").checked, box("posts:schedule").checked, box("posts:delete").checked]).toEqual([
      true,
      true,
      false,
    ]);
    await toggle("posts:schedule");
    expect(dialog()).toContain("can no longer schedule or publish");
    await press("confirm-run");
    expect(sent).toEqual([
      {
        scopes: ["posts:read", "offline_access"],
        previous_scopes: ["offline_access", "posts:read", "posts:schedule"],
      },
    ]);
    expect(byId("grant-saved")?.textContent).toContain("holds now");
  });

  it("says that deleting also needs the agent's own delete setting, and what removing it stops", async () => {
    stub({ grant: { scopes: ["posts:read", "posts:delete"] } });
    await open();
    expect(dialog()).toContain("delete setting");
    await toggle("posts:delete");
    expect(dialog()).toContain("can no longer delete posts");
  });

  it("keeps at least one permission", async () => {
    const sent = stub({ grant: { scopes: ["posts:read"] } });
    await open();
    await toggle("posts:read");
    expect(dialog()).toContain("Keep at least one permission");
    await press("confirm-run");
    expect(sent).toHaveLength(0);
  });

  it.each([
    ["a set changed meanwhile", 409, "conflict", "version_changed", "Reload the page"],
    ["a holder who may not approve", 403, "forbidden", "decide_needs_approver", "cannot approve posts"],
    ["a holder who is no admin", 403, "forbidden", "delete_needs_admin", "Owner or Admin"],
    ["an archived workspace", 403, "forbidden", "workspace_archived", "archived"],
  ])("says why it refused %s", async (_case, status, code, reason, words) => {
    stub({ patch: () => refusal(code, status, { reason }) });
    await open();
    await press("confirm-run");
    expect(dialog()).toContain(words);
  });
});

describe("after a saved change", () => {
  it("drops the saved message once the grant is revoked", async () => {
    stub();
    await open();
    await toggle("posts:schedule");
    await press("confirm-run");
    expect(byId("grant-saved")).not.toBeNull();
    await press("grant-revoke-g1");
    await press("confirm-run");
    expect(byId("grant-saved")).toBeNull();
  });
});

describe("whose app it is", () => {
  it.each([
    ["en", "Only the person who connected the app can add permissions."],
    ["ar", "لا يضيف الصلاحيات إلا من وصل التطبيق."],
  ] as const)("offers only what another person's app holds, in %s", async (locale, words) => {
    const sent = stub({ others: true });
    await open(locale);
    expect(dialog()).toContain(words);
    const offered = [...document.querySelectorAll('[data-testid^="grant-scope-"]')];
    expect(offered.map((one) => one.getAttribute("data-testid"))).toEqual([
      "grant-scope-posts:read",
      "grant-scope-posts:schedule",
    ]);
    await toggle("posts:schedule");
    await press("confirm-run");
    expect(sent).toEqual([
      {
        scopes: ["posts:read", "offline_access"],
        previous_scopes: ["offline_access", "posts:read", "posts:schedule"],
      },
    ]);
  });

  it("offers every permission for the person's own app", async () => {
    stub();
    await open();
    expect(box("posts:delete")).toBeTruthy();
    expect(dialog()).not.toContain("Only the person who connected the app");
  });
});

describe("an answer that does not arrive", () => {
  const lost = () => {
    throw new TypeError("Failed to fetch");
  };

  it.each([
    ["no answer", lost],
    ["a server error", () => refusal("internal_error", 500)],
  ])("says the outcome is unknown after %s and reads the apps again", async (_case, patch) => {
    stub({ patch });
    await open();
    const reads = () =>
      vi.mocked(globalThis.fetch).mock.calls.filter(([path]) => String(path).includes("scope=mine")).length;
    const before = reads();
    await press("confirm-run");
    expect(dialog()).toContain("We do not know whether the change was saved");
    expect(dialog()).not.toContain("Nothing was");
    expect(reads()).toBeGreaterThan(before);
  });
});

describe("a permission not in effect", () => {
  it("marks a delete permission that is not in effect", async () => {
    stub({ grant: { scopes: ["posts:read", "posts:delete"], delete_not_live: true } });
    await openApp("/account/connected-apps");
    expect(byId("grant-delete-not-live")?.textContent).toContain("not in effect");
  });
});
