import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  click,
  closeApp,
  json,
  openApp,
  optionTexts,
  pick,
  refusal,
  roleOf,
  selectTrigger,
  settle,
  stubApi,
} from "../../../../test/support/app";
import { isolate } from "../../../ui/dir-text";

// The calls keys and apps made to one workspace: who called, what they called and how it ended, filtered by one of
// them or by the class of the status.
const KEY = "0190a000-0000-7000-8000-0000000000c1";

const call = (n: number, change: Record<string, unknown> = {}) => ({
  at: "2026-12-20T10:00:00.000Z",
  request_id: `req-${n}`,
  method: "GET",
  route: "/api/v1/workspaces/{workspace_id}/posts",
  status: 200,
  duration_ms: 34,
  tool: null,
  principal: { kind: "api_key", id: KEY, name: "Nightly job" },
  ...change,
});

const apiKey = (id: string, name: string, change: Record<string, unknown> = {}) => ({
  id,
  public_id: "ABCDEFGHIJKLMNOP",
  name,
  scopes: ["posts:read"],
  workspace_count: 1,
  expires_at: null,
  never_expires_reason: null,
  last_used_at: null,
  revoked_at: null,
  created_at: "2026-12-01T10:00:00.000Z",
  creator_id: null,
  creator_name: null,
  ...change,
});

const appOf = (name: string, grants: [id: string, workspace: string, member: string][]) => ({
  client_id: `client-${name}`,
  name,
  publisher_host: null,
  verified: false,
  grants: grants.map(([id, workspace, member]) => ({
    id,
    workspace_id: workspace,
    workspace_name: workspace,
    user_id: member,
    user_name: member,
    scopes: ["posts:read"],
    granted_at: "2026-12-01T10:00:00.000Z",
    last_used_at: null,
  })),
});

interface Setup {
  rows?: unknown[];
  list?: () => Response;
  role?: string;
  /** Pages of the workspace's keys; a `Response` in place of them answers the first read. */
  keys?: unknown[][] | Response;
  mine?: unknown[];
  members?: unknown[] | Response;
}

const onePage = (data: unknown[], next: string | null = null) => json({ data, meta: { next_cursor: next } });

function callerList(setup: Setup, url: URL): Response | undefined {
  if (url.pathname.endsWith("/api-keys")) {
    if (setup.keys instanceof Response) return setup.keys.clone();
    const pages = setup.keys ?? [[]];
    const at = Number(url.searchParams.get("cursor") ?? 0);
    return onePage(pages[at] ?? [], at + 1 < pages.length ? String(at + 1) : null);
  }
  if (url.pathname !== "/api/me/connected-apps") return undefined;
  if (url.searchParams.get("scope") === "mine") return onePage(setup.mine ?? []);
  return setup.members instanceof Response ? setup.members.clone() : onePage(setup.members ?? []);
}

function stubLog(setup: Setup = {}) {
  const asked: URLSearchParams[] = [];
  stubApi({ workspaces: roleOf(setup.role ?? "owner") });
  const inner = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      const url = new URL(path, "http://same-origin.invalid");
      const { pathname, searchParams } = url;
      const listed = callerList(setup, url);
      if (listed) return listed;
      if (!pathname.endsWith("/request-log")) return inner(path, init);
      asked.push(searchParams);
      if (setup.list) return setup.list();
      const filtered = searchParams.has("status") ? [] : (setup.rows ?? [call(1)]);
      return json({ data: filtered, meta: { next_cursor: null } });
    }),
  );
  return { asked };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  closeApp();
});

const all = (id: string) => [...document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];
const byId = (id: string) => all(id)[0] ?? null;
const open = (locale: "en" | "ar" = "en") => openApp("/w/w1/settings/request-log", locale);
const shown = () => document.body.textContent ?? "";

describe("a call of a deprecated route", () => {
  it("shows the chip with the removal date and what to use instead, left to right", async () => {
    const deprecation = { sunset: "2027-06-30T00:00:00.000Z", replacement: "/api/v1/new" };
    stubLog({ rows: [call(1, { deprecation }), call(2)] });
    await open();
    const chips = all("request-deprecated");
    expect(chips).toHaveLength(1);
    expect(chips[0]?.textContent).toContain("Deprecated");
    expect(chips[0]?.textContent).toContain("June 30, 2027");
    expect(chips[0]?.textContent).toContain("Use instead:");
    expect(chips[0]?.querySelector('bdi[dir="ltr"]')?.textContent).toBe("/api/v1/new");
  });
});

describe("a row of the request log", () => {
  it.each([
    ["a key", { kind: "api_key", name: "Nightly job" }, "API key", "Nightly job"],
    ["an app", { kind: "app", name: "Terminal" }, "Connected app", "Terminal"],
    ["a removed one", { kind: "removed", name: null }, "Removed key or app", null],
    ["a key with no name", { kind: "api_key", name: null }, "Removed key or app", null],
  ])("names %s", async (_case, principal, kind, name) => {
    stubLog({ rows: [call(1, { principal: { id: KEY, ...principal } })] });
    await open();
    const who = byId("request-principal");
    expect(who?.textContent).toContain(kind);
    if (name !== null) expect(who?.querySelector('bdi[dir="auto"]')?.textContent).toBe(name);
  });

  it("shows the route left to right with its method, the status, the time taken, the id and the tool", async () => {
    localStorage.setItem("shoutory.zone", "Africa/Cairo");
    stubLog({ rows: [call(7, { status: 403, tool: "list_channels", method: "POST", route: "/mcp" })] });
    await open();
    expect(byId("request-route")?.getAttribute("dir")).toBe("ltr");
    expect(byId("request-route")?.textContent).toBe("POST /mcp");
    expect(byId("request-status")?.textContent).toBe("403");
    expect(byId("request-duration")?.textContent).toBe("34 ms");
    expect(byId("request-id")?.textContent).toBe("req-7");
    expect(byId("request-tool")?.textContent).toContain("list_channels");
    expect(document.querySelector("time")?.textContent).toBe("December 20, 2026 at 12:00 PM");
  });

  it("says the page lists calls to this workspace, in Arabic too", async () => {
    stubLog();
    await open("ar");
    expect(byId("request-intro")?.textContent).toContain("مساحة العمل هذه");
  });
});

describe("filtering the request log", () => {
  it("asks for one status class and offers to clear a filter that finds nothing", async () => {
    const { asked } = stubLog();
    await open();
    pick(document.body, "Result", "Client errors (4xx)");
    await settle();
    expect(asked.at(-1)?.get("status")).toBe("4xx");
    expect(document.querySelector('[data-kind="filtered-out"]')).not.toBeNull();
    const clear = [...document.querySelectorAll("button")].find((b) => b.textContent === "Clear filters");
    click(clear as HTMLElement);
    await settle();
    expect(asked.at(-1)?.has("status")).toBe(false);
    expect(all("request-row")).toHaveLength(1);
  });

  it("starts afresh for another workspace", async () => {
    const { asked } = stubLog();
    const { router } = await open();
    pick(document.body, "Result", "Client errors (4xx)");
    await settle();
    await act(async () => void (await router.navigate("/w/w2/settings/request-log")));
    await settle();
    expect(asked.at(-1)?.has("status")).toBe(false);
    expect(all("request-row")).toHaveLength(1);
  });

  it("asks for one key by its id", async () => {
    const { asked } = stubLog();
    await open();
    pick(document.body, "Key or app", `API key: ${isolate("Nightly job")}`);
    await settle();
    expect(asked.at(-1)?.get("principal")).toBe(KEY);
  });
});

const offered = async () => {
  click(selectTrigger(document.body, "Key or app"));
  await settle();
  return optionTexts().map((text) => text?.replaceAll(/\p{Bidi_Control}/gu, ""));
};

describe("who the request log can be filtered by", () => {
  it("offers every key and app of this workspace, though no loaded row holds them", async () => {
    stubLog({
      rows: [],
      keys: [
        [apiKey("k1", "Reporting")],
        [apiKey("k2", "Old script", { revoked_at: "2026-12-02T10:00:00Z" })],
      ],
      mine: [
        appOf("Terminal", [
          ["g1", "w1", "Me"],
          ["g2", "w2", "Me"],
        ]),
      ],
      members: [appOf("Planner", [["g3", "w1", "Dana"]])],
    });
    await open();
    expect(await offered()).toEqual([
      "All keys and apps",
      "API key: Reporting",
      "API key: Old script",
      "Connected app: Terminal (Me)",
      "Connected app: Planner (Dana)",
    ]);
  });

  it("asks for an app by its grant and keeps a removed caller seen in a row", async () => {
    const gone = { kind: "removed", id: "0190a000-0000-7000-8000-00000000dead", name: null };
    const { asked } = stubLog({
      rows: [call(1, { principal: gone })],
      members: [appOf("Planner", [["g3", "w1", "Dana"]])],
    });
    await open();
    expect(await offered()).toContain("Removed key or app: 0000dead");
    click(document.querySelectorAll<HTMLElement>('[role="option"]')[1] as HTMLElement);
    await settle();
    expect(asked.at(-1)?.get("principal")).toBe("g3");
  });

  it.each([
    ["keys", { keys: refusal("internal_error", 500), members: [appOf("Planner", [["g3", "w1", "Dana"]])] }],
    ["apps", { keys: [[apiKey("k1", "Reporting")]], members: refusal("internal_error", 500) }],
  ])("offers what it has and says so when the %s cannot be listed", async (_which, setup) => {
    stubLog({ rows: [], ...setup });
    await open();
    expect(byId("request-callers-partial")?.textContent).toContain("could not be listed");
    expect(await offered()).toHaveLength(2);
  });
});

describe("the states of the request log", () => {
  it("says what will appear when there is no call yet", async () => {
    stubLog({ rows: [] });
    await open();
    expect(document.querySelector('[data-kind="first-use"]')).not.toBeNull();
  });

  it("shows the request id of a failed read", async () => {
    stubLog({ list: () => refusal("internal_error", 500) });
    await open();
    expect(shown()).toContain("req-42");
  });

  it("tells a member without the permission why the page is empty", async () => {
    const { asked } = stubLog({ role: "viewer" });
    await open();
    expect(shown()).toContain("permission to manage developer tools");
    expect(asked).toHaveLength(0);
  });
});
