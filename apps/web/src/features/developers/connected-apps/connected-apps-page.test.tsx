import { afterEach, describe, expect, it, vi } from "vitest";
import {
  click,
  closeApp,
  json,
  onPhone,
  openApp,
  pageOf,
  refusal,
  settle,
  stubApi,
  WORKSPACES,
} from "../../../../test/support/app";
import type { AppGroup } from "./connected-apps-data";

// The connected apps screen: a person's own grants by app, the members' grants only for those who manage developer
// access, and a revoke that shows its impact first and changes the list only after the server confirms.
const grant = (id: string, over: Partial<AppGroup["grants"][number]> = {}) => ({
  id,
  workspace_id: "w1",
  workspace_name: "Acme One",
  user_id: "u1",
  user_name: "Person Sample",
  scopes: ["posts:read", "offline_access"],
  granted_at: "2026-12-01T10:00:00.000Z",
  last_used_at: null,
  ...over,
});
const app = (id: string, grants: AppGroup["grants"], over: Partial<AppGroup> = {}): AppGroup => ({
  client_id: id,
  name: `App ${id}`,
  publisher_host: "app.example.test",
  verified: false,
  grants,
  ...over,
});

type Call = { method: string; path: string };
interface Setup {
  mine?: () => AppGroup[];
  members?: () => AppGroup[];
  role?: string;
  revoke?: () => Response;
  list?: () => Response;
}

function stub(setup: Setup = {}) {
  const role = setup.role ?? "owner";
  stubApi({ workspaces: pageOf(WORKSPACES.map((workspace) => ({ ...workspace, role }))) });
  const calls: Call[] = [];
  const inner = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      const { pathname, search } = new URL(path, "http://same-origin.invalid");
      if (!pathname.startsWith("/api/me/connected-apps")) return inner(path, init);
      const method = init?.method ?? "GET";
      calls.push({ method, path: pathname + search });
      if (method === "DELETE") return Promise.resolve((setup.revoke ?? (() => json({ data: null })))());
      if (setup.list) return Promise.resolve(setup.list());
      const rows = search.includes("scope=workspace")
        ? (setup.members ?? (() => []))()
        : (setup.mine ?? (() => []))();
      return Promise.resolve(json({ data: rows, meta: { next_cursor: null } }));
    }),
  );
  return calls;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  closeApp();
});

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`) as HTMLElement;
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"], [role="alertdialog"]');
const open = (locale: "en" | "ar" = "en") => openApp("/account/connected-apps", locale);

describe("the list of connected apps", () => {
  it("shows each app once with its workspaces, scopes in plain words, last use and the not-verified label", async () => {
    stub({
      mine: () => [
        app("a1", [
          grant("g1", { last_used_at: "2026-12-05T09:00:00.000Z" }),
          grant("g2", { workspace_id: "w2", workspace_name: "Acme Two" }),
        ]),
      ],
    });
    const { host } = await open();
    const groups = [...host.querySelectorAll('[data-testid="app-group"]')];
    expect(groups).toHaveLength(1);
    expect(byId("app-unverified").textContent).toBe("Not verified");
    const rows = [...(groups[0]?.querySelectorAll('[data-testid="grant-row"]') ?? [])];
    // On a wide screen the column header labels each value.
    expect([...(groups[0]?.querySelectorAll("th") ?? [])].map((head) => head.textContent)).toEqual([
      "Workspace",
      "Can do",
      "Connected",
      "Last used",
      "Actions",
    ]);
    expect(rows.map((row) => row.querySelector("td")?.textContent)).toEqual(["Acme One", "Acme Two"]);
    expect(rows[0]?.textContent).toContain("Read posts, Stay connected until you remove it");
    expect(rows[0]?.textContent).not.toContain("Never used");
    expect(rows[1]?.textContent).toContain("Never used");
  });
});

describe("the list of connected apps on a phone", () => {
  it("names each value by its term in the card", async () => {
    onPhone();
    stub({ mine: () => [app("a1", [grant("g1")])] });
    await open();
    const terms = [...byId("grant-row").querySelectorAll("dt")].map((term) => [
      term.textContent,
      term.nextElementSibling?.textContent,
    ]);
    expect(terms.slice(0, 2)).toEqual([
      ["Workspace", "Acme One"],
      ["Can do", "Read posts, Stay connected until you remove it"],
    ]);
    expect(document.querySelector("table")).toBeNull();
  });
});

describe("a list with nothing to show", () => {
  it("says no apps are connected, and an owner sees no member section when nobody has connected one", async () => {
    stub();
    const { host } = await open();
    expect(host.textContent).toContain("No apps are connected");
    expect(byId("members-empty").textContent).toBe("No member has connected an app.");
  });

  it("shows the error with a retry when the list cannot be read", async () => {
    stub({ list: () => refusal("service_unavailable", 503) });
    const { host } = await open();
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    expect(host.textContent).toContain("Retry");
  });
});

describe("who sees the members' grants", () => {
  it("a role without the developers code never asks for them", async () => {
    const calls = stub({ role: "editor", mine: () => [app("a1", [grant("g1")])] });
    const { host } = await open();
    expect(calls.map((call) => call.path)).toEqual(["/api/me/connected-apps?scope=mine&limit=100"]);
    expect(host.textContent).not.toContain("Apps your members connected");
  });

  it("an owner sees them with the member's name, and the revoke names the member", async () => {
    const calls = stub({ members: () => [app("a2", [grant("g9", { user_name: "Dana Member" })])] });
    const { host } = await open();
    expect(calls.map((call) => call.path)).toContain("/api/me/connected-apps?scope=workspace&limit=100");
    expect(host.textContent).toContain("Dana Member");
    click(byId("grant-revoke-g9"));
    await settle();
    expect(dialog()?.textContent).toContain("This removes the connection of Dana Member");
  });

  it("the revoke names a member who has left as such", async () => {
    stub({ members: () => [app("a2", [grant("g9", { user_name: null })])] });
    await open();
    click(byId("grant-revoke-g9"));
    await settle();
    expect(dialog()?.textContent).toContain("the connection of A member who has left to");
  });
});

describe("revoking", () => {
  it("shows the impact first and sends nothing until it is confirmed, then reads the list again", async () => {
    let rows = [app("a1", [grant("g1"), grant("g2", { workspace_id: "w2", workspace_name: "Acme Two" })])];
    const calls = stub({ mine: () => rows });
    await open();
    click(byId("grant-revoke-g2"));
    await settle();
    expect(dialog()?.textContent).toContain("can no longer use Acme Two");
    expect(calls.filter((call) => call.method === "DELETE")).toEqual([]);
    rows = [app("a1", [grant("g1")])];
    click(byId("confirm-run"));
    await settle();
    expect(calls.filter((call) => call.method === "DELETE")).toEqual([
      { method: "DELETE", path: "/api/me/connected-apps/grants/g2" },
    ]);
    expect(document.querySelectorAll('[data-testid="grant-row"]')).toHaveLength(1);
  });

  it("revokes a whole app and says how many workspaces it loses", async () => {
    const calls = stub({
      mine: () => [app("a1", [grant("g1"), grant("g2", { workspace_id: "w2", workspace_name: "Acme Two" })])],
    });
    await open();
    click(byId("app-revoke-a1"));
    await settle();
    expect(dialog()?.textContent).toContain("loses access to 2 workspaces");
    click(byId("confirm-run"));
    await settle();
    expect(calls.filter((call) => call.method === "DELETE")).toEqual([
      { method: "DELETE", path: "/api/me/connected-apps/clients/a1" },
    ]);
  });

  it("keeps the grant on screen and says so when the server refuses", async () => {
    stub({ mine: () => [app("a1", [grant("g1")])], revoke: () => refusal("not_found", 404) });
    await open();
    click(byId("grant-revoke-g1"));
    await settle();
    click(byId("confirm-run"));
    await settle();
    expect(dialog()?.querySelector('[role="alert"]')).not.toBeNull();
    expect(document.querySelectorAll('[data-testid="grant-row"]')).toHaveLength(1);
  });
});

describe("the structure of the page", () => {
  it("makes the scrolling table a named region the keyboard can reach", async () => {
    stub({ mine: () => [app("a1", [grant("g1")])] });
    await open();
    const region = byId("connected-apps-scroll");
    expect([region.tagName, region.getAttribute("tabindex")]).toEqual(["SECTION", "0"]);
    expect(region.getAttribute("aria-label")).toBeTruthy();
  });

  it("runs the headings h1, h2, h3 with no level skipped, members' section included", async () => {
    stub({
      mine: () => [app("a1", [grant("g1")])],
      members: () => [app("a2", [grant("g9", { user_name: "Dana Member" })])],
    });
    const { host } = await open();
    const levels = [...host.querySelectorAll("h1, h2, h3, h4")].map((h) => Number(h.tagName.slice(1)));
    expect(levels[0]).toBe(1);
    expect(levels.every((level, i) => i === 0 || level - (levels[i - 1] ?? 0) <= 1)).toBe(true);
    expect(levels).toContain(3);
  });
});

describe("in Arabic", () => {
  it.each([
    [2, "مساحتي عمل"],
    [3, "3 مساحات عمل"],
  ])("says the number of workspaces an app loses in the Arabic plural form (%s)", async (count, words) => {
    const grants = Array.from({ length: count }, (_, i) =>
      grant(`g${i}`, { workspace_id: `w${i}`, workspace_name: `Acme ${i}` }),
    );
    stub({ mine: () => [app("a1", grants)] });
    await open("ar");
    click(byId("app-revoke-a1"));
    await settle();
    expect(dialog()?.textContent).toContain(words);
  });

  it("shows the heading and the revoke impact in Arabic", async () => {
    stub({ mine: () => [app("a1", [grant("g1")])] });
    const { host } = await open("ar");
    expect(host.querySelector("h1")?.textContent).toBe("التطبيقات المتصلة");
    click(byId("grant-revoke-g1"));
    await settle();
    expect(dialog()?.textContent).toContain("App a1");
    expect(dialog()?.textContent).toContain("لم يعد بإمكان");
  });
});
