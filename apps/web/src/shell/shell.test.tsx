import { act } from "react";
import type { RouteObject } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  byText,
  click,
  closeApp,
  json,
  ORGS,
  openApp,
  pageOf,
  press,
  refusal,
  settle,
  stubApi,
  WORKSPACE_KEY,
  WORKSPACES,
} from "../../test/support/app";
import { routes } from "../routes";

afterEach(closeApp);

const HELP = 'a[href="https://docs.shoutory.com"]';

describe("the shell frame", () => {
  it("has landmarks, one Help link in the top bar and exactly one main to skip to", async () => {
    stubApi();
    const { host } = await openApp("/w/w1");
    expect(host.querySelector("header nav, nav")).not.toBeNull();
    expect(host.querySelectorAll(HELP)).toHaveLength(1);
    const help = host.querySelector(`header ${HELP}`);
    expect(help?.getAttribute("target")).toBe("_blank");
    expect(help?.getAttribute("rel")).toMatch(/noopener/);
    expect(help?.getAttribute("rel")).toMatch(/noreferrer/);
    expect(help?.getAttribute("aria-label")).toMatch(/new tab/i);
    expect(host.querySelectorAll("main")).toHaveLength(1);
    expect(host.querySelector("main#main")?.getAttribute("tabindex")).toBe("-1");
  });

  it("the skip link is the first link and moves focus into main", async () => {
    stubApi();
    const { host } = await openApp("/w/w1");
    const skip = host.querySelector<HTMLAnchorElement>("a");
    expect(skip?.getAttribute("href")).toBe("#main");
    click(skip as HTMLElement);
    expect(host.querySelector("main#main")?.contains(document.activeElement)).toBe(true);
  });
});

const ADMIN_READ = "/api/v1/instance/admin";
const NOTICE = { text: "Down on <b>Friday</b> ليلا", ends_at: "2099-01-01T00:00:00.000Z" };
const noticed = (notice: object | null) => () => json({ data: { admin: false, notice } });
const lineOf = (host: ParentNode) => host.querySelector('[data-testid="instance-notice"]');
const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

describe("the notice to everyone", () => {
  it("is the first thing in main: a named region, its text as written and in its own direction", async () => {
    stubApi({ admin: noticed(NOTICE) });
    const { host } = await openApp("/w/w1");
    const line = lineOf(host);
    expect(host.querySelector("main")?.firstElementChild).toBe(line);
    expect(line?.tagName).toBe("SECTION");
    expect(document.getElementById(line?.getAttribute("aria-labelledby") ?? "")?.textContent).toBe("Notice");
    expect(line?.querySelector('[dir="auto"]')?.textContent).toBe(NOTICE.text);
    expect(line?.querySelector("b, a")).toBeNull();
  });

  it.each([
    ["no notice", null],
    ["a notice that has ended", { ...NOTICE, ends_at: "2000-01-01T00:00:00.000Z" }],
  ])("has no line for %s", async (_name, notice) => {
    stubApi({ admin: noticed(notice) });
    const { host } = await openApp("/w/w1");
    expect(lineOf(host)).toBeNull();
  });
});

describe("the notice in a tab that stays open", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("leaves at its end time", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    stubApi({ admin: noticed({ ...NOTICE, ends_at: new Date(Date.now() + 90_000).toISOString() }) });
    const { host } = await openApp("/w/w1");
    expect(lineOf(host)).not.toBeNull();
    await advance(90_000);
    expect(lineOf(host)).toBeNull();
  });

  it.each([
    ["when the window gets the focus", async () => void act(() => window.dispatchEvent(new Event("focus")))],
    ["after 5 minutes", () => advance(5 * 60_000)],
  ])("reaches a tab already open %s, by a read that keeps no session alive", async (_name, later) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let notice: object | null = null;
    const stub = stubApi({ admin: () => json({ data: { admin: false, notice } }) });
    const { host } = await openApp("/w/w1");
    expect(lineOf(host)).toBeNull();
    notice = NOTICE;
    await later();
    await settle();
    expect(lineOf(host)?.textContent).toContain(NOTICE.text);
    const [, init] = stub.mock.calls.filter(([url]) => url === ADMIN_READ).at(-1) ?? [];
    expect(new Headers(init?.headers).get("x-shoutory-session-peek")).toBe("1");
  });

  it("takes nobody off their page when a timed read finds the session over", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let over = false;
    stubApi({
      admin: () =>
        over ? refusal("unauthenticated", 401) : json({ data: { admin: false, notice: NOTICE } }),
    });
    const { host, router } = await openApp("/w/w1");
    over = true;
    await advance(5 * 60_000);
    await settle();
    expect(router.state.location.pathname).toBe("/w/w1");
    expect(lineOf(host)).not.toBeNull();
  });
});

describe("the Calendar link", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sits after Home in the rail, goes to the workspace's calendar, and is in the bar, not More", async () => {
    stubApi();
    const { host } = await openApp("/w/w1");
    const rail = [...(host.querySelector("nav")?.querySelectorAll("a") ?? [])].map(
      (link) => link.textContent,
    );
    expect(rail.slice(0, 5)).toEqual(["New post", "Home", "Calendar", "Board", "Posts"]);
    const link = [...host.querySelectorAll<HTMLAnchorElement>("nav a")].find(
      (one) => one.textContent === "Calendar",
    );
    expect(link?.getAttribute("href")).toBe("/w/w1/calendar");
    expect(link?.className).not.toContain("max-md:hidden");
    press(host.querySelector('[data-testid="nav-more"]') as HTMLElement, "Enter");
    await settle();
    expect(document.querySelector('[data-testid="nav-more-calendar"]')).toBeNull();
  });

  it("stands between Home and New post in the phone's bar", async () => {
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query) =>
        ({
          matches: query === "(width < 48rem)",
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }) as never,
    );
    stubApi();
    const { host } = await openApp("/w/w1");
    const bar = [...host.querySelectorAll("nav a")]
      .filter((link) => !link.classList.contains("max-md:hidden"))
      .map((link) => link.textContent);
    expect(bar).toEqual(["Home", "Calendar", "New post", "Posts"]);
  });
});

describe("the Board link", () => {
  it("sits after Calendar in the rail and goes to the workspace's board", async () => {
    stubApi();
    const { host } = await openApp("/w/w1");
    const rail = [...host.querySelectorAll<HTMLAnchorElement>("nav a")];
    const names = rail.map((link) => link.textContent);
    expect(names.indexOf("Board")).toBe(names.indexOf("Calendar") + 1);
    expect(rail[names.indexOf("Board")]?.getAttribute("href")).toBe("/w/w1/board");
  });
});

describe("the rail and the notification settings", () => {
  it("has no link of its own to the notification settings, which a Settings page leads to", async () => {
    stubApi();
    const { host } = await openApp("/w/w1");
    const hrefs = [...host.querySelectorAll<HTMLAnchorElement>("nav a")].map((link) =>
      link.getAttribute("href"),
    );
    expect(hrefs.filter((href) => href?.includes("/settings/notifications"))).toEqual([]);
  });
});

describe("the bottom navigation", () => {
  it("More lists the remaining links and opens and closes by keyboard", async () => {
    stubApi();
    const { host } = await openApp("/w/w1");
    const more = host.querySelector<HTMLElement>('[data-testid="nav-more"]');
    expect(more).not.toBeNull();
    expect(document.querySelector('[role="menu"]')).toBeNull();
    more?.focus();
    press(more as HTMLElement, "Enter");
    await settle();
    const menu = document.querySelector('[role="menu"]');
    expect(menu).not.toBeNull();
    const kept = ["labels", "campaigns", "queues", "media", "settings"];
    for (const key of kept) expect(menu?.querySelector(`[data-testid="nav-more-${key}"]`)).not.toBeNull();
    for (const key of ["home", "posts", "new-post"]) {
      expect(menu?.querySelector(`[data-testid="nav-more-${key}"]`)).toBeNull();
    }
    press(menu as Element, "Escape");
    await settle();
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(more);
  });

  it("choosing a link in More goes there", async () => {
    stubApi();
    const { host, router } = await openApp("/w/w1");
    press(host.querySelector('[data-testid="nav-more"]') as HTMLElement, "Enter");
    await settle();
    click(document.querySelector('[data-testid="nav-more-labels"]') as HTMLElement);
    await settle();
    expect(router.state.location.pathname).toBe("/w/w1/labels");
  });
});

function unreadableStorage() {
  vi.stubGlobal("localStorage", {
    getItem: () => {
      throw new Error("storage is blocked");
    },
    setItem: () => undefined,
    removeItem: () => undefined,
    clear: () => undefined,
  });
}

describe("the All clients link", () => {
  const allClients = (host: HTMLElement) =>
    [...host.querySelectorAll<HTMLAnchorElement>("nav a")].find((one) => one.textContent === "All clients");

  it("is in the rail for a person who reaches several clients, and not for a member of one", async () => {
    stubApi();
    const { host } = await openApp("/w/w1");
    expect(allClients(host)?.getAttribute("href")).toBe("/o/o1");
    closeApp();
    stubApi({
      organizations: pageOf(ORGS.map((one) => ({ ...one, org_role: "member" }))),
      workspaces: pageOf([WORKSPACES[0]]),
    });
    const alone = await openApp("/w/w1");
    expect(allClients(alone.host)).toBeUndefined();
  });
});

describe("opening a workspace", () => {
  it.each([
    ["nothing stored", null, "/w/w1"],
    ["a stored workspace", "w2", "/w/w2"],
    ["a stored id that no longer exists", "gone", "/w/w1"],
    ["unreadable storage", "throws", "/w/w1"],
  ])("`/` with %s opens the expected workspace", async (_name, stored, expected) => {
    // One client each: a person who reaches several clients of an organization lands on All clients instead.
    const one = (id: string) => ({ ...WORKSPACES[0], id, organization_id: id });
    stubApi({ workspaces: pageOf([one("w1"), one("w2")]) });
    if (stored === "throws") unreadableStorage();
    else if (stored) localStorage.setItem(WORKSPACE_KEY, stored);
    const { router } = await openApp("/");
    expect(router.state.location.pathname).toBe(expected);
  });

  it("remembers the workspace that was opened", async () => {
    stubApi();
    await openApp("/w/w2");
    expect(localStorage.getItem(WORKSPACE_KEY)).toBe("w2");
  });

  // A workspace one was removed from and one that never existed read the same.
  it("an id that is not one of my workspaces says it cannot be opened", async () => {
    stubApi();
    const { host } = await openApp("/w/nope");
    expect(host.querySelector("h1")?.textContent).toBe("You cannot open this workspace");
    expect(host.textContent).toMatch(/removed from it, or it does not exist/);
    expect(document.title).toBe("You cannot open this workspace - Shoutory");
  });

  it("the workspace page shows the first-use state when there is nothing to show", async () => {
    stubApi({ workspaces: () => json({ data: [], meta: { next_cursor: null } }) });
    const { host } = await openApp("/w/w1");
    expect(host.querySelector('main [data-kind="first-use"]')).not.toBeNull();
  });
});

const ARCHIVED = "2026-11-25T10:00:00.000Z";
const archivedOnly = (ids: string[]) =>
  pageOf(WORKSPACES.map((row) => (ids.includes(row.id) ? { ...row, archived_at: ARCHIVED } : row)));

describe("an archived workspace", () => {
  it.each([
    ["a stored workspace that is archived", ["w2"], "w2", "/w/w1"],
    ["the first workspace archived", ["w1"], null, "/w/w2"],
    ["every workspace archived", ["w1", "w2", "w3"], "w2", "/w/w2"],
  ])("`/` with %s lands on an active one while one exists", async (_name, ids, stored, expected) => {
    stubApi({ workspaces: archivedOnly(ids) });
    if (stored) localStorage.setItem(WORKSPACE_KEY, stored);
    const { router } = await openApp("/");
    expect(router.state.location.pathname).toBe(expected);
  });

  it("an archived workspace shows the read-only banner with Restore on its screens, and the switcher marks it", async () => {
    stubApi({ workspaces: archivedOnly(["w1"]) });
    const { host } = await openApp("/w/w1");
    // The banner's code is asked for only in an archived workspace, so it follows the page.
    const shown = () => host.querySelector('main [data-testid="archived-banner"]');
    await vi.waitFor(() => expect(shown()).not.toBeNull());
    const banner = shown();
    expect(banner?.textContent).toMatch(/acme one is archived\. it is read-only/i);
    expect(banner?.querySelector('[data-testid="workspace-restore"]')).not.toBeNull();
    press(document.body, "k", { ctrlKey: true });
    const marks = [...document.querySelectorAll('[role="option"]')].map((option) => option.textContent);
    expect(marks.slice(0, 2)).toEqual(["Acme One (Archived)", "Acme Two"]);
    closeApp();
    stubApi({ workspaces: archivedOnly(["w1"]) });
    const other = await openApp("/w/w2");
    expect(other.host.querySelector('[data-testid="archived-banner"]')).toBeNull();
    expect(other.host.querySelector('[data-testid="banner-room"]')).toBeNull();
  });
});

describe("a failed list", () => {
  it.each([
    ["the workspaces", { workspaces: () => refusal("internal_error", 500) }],
    ["the organizations", { organizations: () => refusal("service_unavailable", 503) }],
  ])("%s fails inline: the panel is in the top bar and the frame stays", async (_name, api) => {
    stubApi(api);
    const { host } = await openApp("/w/w1");
    expect(host.querySelector('header [role="alert"]')?.textContent).toContain("Details");
    expect(host.querySelector("nav")).not.toBeNull();
    expect(host.querySelectorAll(HELP)).toHaveLength(1);
    expect(host.querySelector("main#main")).not.toBeNull();
  });

  it("Retry asks for the lists again and the panel goes once they load", async () => {
    let calls = 0;
    const stub = stubApi({
      workspaces: () =>
        ++calls === 1
          ? refusal("internal_error", 500)
          : json({ data: WORKSPACES, meta: { next_cursor: null } }),
    });
    const { host } = await openApp("/w/w1");
    click(byText(host, 'header [role="alert"] button', "Retry"));
    await vi.waitFor(() => expect(host.querySelector('header [role="alert"]')).toBeNull());
    const lists = stub.mock.calls.filter(
      ([path]) => new URL(path, "http://same-origin.invalid").pathname === "/api/v1/workspaces",
    );
    expect(lists).toHaveLength(2);
  });
});

describe("while the lists load", () => {
  it.each([
    ["299 ms", 299, ""],
    ["301 ms", 301, "Loading"],
    ["10.1 s", 10_100, "Still loading"],
  ])("after %s the page shows the expected status", async (_name, elapsed, expected) => {
    vi.useFakeTimers();
    stubApi({ workspaces: () => new Promise<Response>(() => undefined) });
    const { host } = await openApp("/w/w1");
    await act(() => vi.advanceTimersByTimeAsync(elapsed));
    const shown = host.querySelector('[role="status"]')?.textContent ?? "";
    if (expected === "") expect(shown).toBe("");
    else expect(shown).toContain(expected);
    if (elapsed > 10_000) expect(byText(host, "button", "Retry")).toBeDefined();
  });
});

describe("a rail link", () => {
  const calendarRoute = () => {
    const find = (list: RouteObject[]): RouteObject | undefined => {
      for (const route of list) {
        if (route.path === "w/:ws/calendar") return route;
        const inner = find(route.children ?? []);
        if (inner) return inner;
      }
      return undefined;
    };
    return find(routes) as RouteObject;
  };

  it.each([
    [
      "the pointer enters it",
      (link: HTMLElement) => link.dispatchEvent(new PointerEvent("pointerover", { bubbles: true })),
    ],
    ["it takes keyboard focus", (link: HTMLElement) => link.focus()],
  ])("starts loading its page's code when %s", async (_name, act_) => {
    const route = calendarRoute();
    const original = route.lazy as NonNullable<RouteObject["lazy"]>;
    const lazy = vi.fn(original as () => Promise<object>);
    Object.assign(route, { lazy });
    try {
      stubApi();
      const { host } = await openApp("/w/w1");
      expect(lazy).not.toHaveBeenCalled();
      const link = host.querySelector<HTMLElement>('[data-testid="nav-calendar"]');
      await act(async () => act_(link as HTMLElement));
      expect(lazy).toHaveBeenCalledTimes(1);
    } finally {
      Object.assign(route, { lazy: original });
    }
  });
});
