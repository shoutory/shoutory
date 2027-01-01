import { afterEach, describe, expect, it, vi } from "vitest";
import {
  byText,
  click,
  closeApp,
  type Organization,
  openApp,
  pageOf,
  press,
  settle,
  stubApi,
  WORKSPACES,
} from "../../test/support/app";

afterEach(() => {
  closeApp();
  vi.restoreAllMocks();
});

const PERSONAL: Organization = { id: "o1", name: "Me", slug: "me", type: "personal", org_role: "owner" };
const personal = {
  organizations: pageOf([PERSONAL]),
  workspaces: pageOf(WORKSPACES.slice(0, 1).map((w) => ({ ...w, organization_type: "personal" }))),
};

const nav = (host: ParentNode) => host.querySelector('nav[aria-label="Main navigation"]') as HTMLElement;
const groups = (host: ParentNode) => [...nav(host).querySelectorAll('[role="group"]')];
const heading = (group: Element) =>
  document.getElementById(group.getAttribute("aria-labelledby") ?? "")?.textContent;
const namesIn = (host: ParentNode, name: string) =>
  groups(host)
    .filter((group) => heading(group) === name)
    .flatMap((group) => [...group.querySelectorAll("a")].map((link) => link.textContent));

describe("the menu is grouped", () => {
  it.each([
    ["an agency workspace", {}, ["Today", "Publishing", "Library", "Clients", "Workspace"]],
    ["a personal workspace", personal, ["Today", "Publishing", "Library", "Workspace"]],
  ])("%s has these groups", async (_name, api, expected) => {
    stubApi(api);
    const { host } = await openApp("/w/w1");
    expect(groups(host).map(heading)).toEqual(expected);
  });

  it("puts each page in its group", async () => {
    stubApi();
    const { host } = await openApp("/w/w1");
    expect(namesIn(host, "Today")).toEqual(["Home", "Calendar"]);
    expect(namesIn(host, "Library")).toEqual(["Media", "Ideas"]);
    expect(namesIn(host, "Publishing")).toContain("Posts");
    expect(namesIn(host, "Workspace")).toContain("Settings");
  });

  it("groups the phone's More menu too", async () => {
    stubApi();
    const { host } = await openApp("/w/w1");
    press(host.querySelector('[data-testid="nav-more"]') as HTMLElement, "Enter");
    await settle();
    const named = [...document.querySelectorAll('[role="menu"] header')].map((one) => one.textContent);
    expect(named).toContain("Library");
  });
});

describe("the current page", () => {
  it("is marked by a fill, an outline and weight, not by colour alone", async () => {
    stubApi();
    const { host } = await openApp("/w/w1/media");
    const current = [...nav(host).querySelectorAll('a[aria-current="page"]')];
    expect(current.map((link) => link.textContent)).toEqual(["Media"]);
    for (const part of ["bg-highlight", "border-link", "font-semibold"])
      expect(current[0]?.classList).toContain(`aria-[current]:${part}`);
    expect(current[0]?.className).not.toContain("link-alone");
  });

  it("gives New post the line under the pointer that every primary button has", async () => {
    stubApi();
    const { host } = await openApp("/w/w1/media");
    const compose = host.querySelector('[data-testid="nav-new-post"]') as HTMLElement;
    expect(compose.classList).toContain("hover:shadow-[inset_0_0_0_1px_var(--color-on-primary)]");
  });

  it("is the only link the pointer leaves as it is: every other one fills under it", async () => {
    stubApi();
    const { host } = await openApp("/w/w1/media");
    const other = nav(host).querySelector('[data-testid="nav-calendar"]') as HTMLElement;
    expect(other.className).toContain("not-aria-[current]:hover:bg-surface-2");
  });
});

// Thirteen pages break a row of tabs in two, so Settings has a list of its own.
describe("the pages inside Settings", () => {
  const under = (query: string) =>
    vi.spyOn(window, "matchMedia").mockImplementation(
      (asked) =>
        ({
          matches: asked === query,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }) as never,
    );
  const inner = (host: ParentNode) => host.querySelector('main nav[aria-label="Settings"]') as HTMLElement;

  it("are a list at the start side of the page at a desk, beside what the page shows", async () => {
    stubApi();
    const { host } = await openApp("/w/w1/settings/general");
    const list = inner(host);
    for (const part of ["flex-col"]) expect(list.classList).toContain(part);
    expect(list.querySelector('[data-testid="tab-general"]')?.getAttribute("aria-current")).toBe("page");
    expect(list.querySelectorAll("a").length).toBeGreaterThan(3);
    const beside = list.nextElementSibling as HTMLElement;
    expect(list.parentElement?.classList).toContain("grid");
    expect(beside.contains(list)).toBe(false);
    // The title stands above both; beside the list is what the page shows.
    expect(beside.textContent).toContain("Late publish window");
  });

  it("are one select under a desk, which goes to the page chosen", async () => {
    under("(width < 64rem)");
    stubApi();
    const { host, router } = await openApp("/w/w1/settings/general");
    expect(inner(host).querySelector("a")).toBeNull();
    const select = inner(host).querySelector('[data-testid="settings-page"]') as HTMLElement;
    expect(select.textContent).toContain("General");
    click(select);
    await settle();
    click(byText(document.body, '[role="option"]', "Link shortener"));
    await settle();
    expect(router.state.location.pathname).toBe("/w/w1/settings/link-shortener");
  });

  it("leave other sections their tabs under a desk", async () => {
    under("(width < 64rem)");
    stubApi();
    const { host } = await openApp("/w/w1/campaigns");
    expect(host.querySelector('[data-testid="tab-labels"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="settings-page"]')).toBeNull();
  });
});

const iconsOf = (links: Iterable<Element>) =>
  [...links].map((link) => [
    link.textContent,
    link.querySelector('svg[aria-hidden="true"]')?.getAttribute("data-icon"),
  ]);

describe("the icons of the menu", () => {
  it("stand beside the words of every item, each its own", async () => {
    stubApi();
    const { host } = await openApp("/w/w1");
    expect(iconsOf(nav(host).querySelectorAll("a"))).toEqual([
      ["New post", "write"],
      ["Home", "home"],
      ["Calendar", "calendar"],
      ["Posts", "posts"],
      ["Queues", "queues"],
      ["Campaigns", "campaigns"],
      ["Media", "media"],
      ["Ideas", "ideas"],
      ["All clients", "clients"],
      ["Approvals", "approvals"],
      ["Share links", "share"],
      ["Channels", "channels"],
      ["Members", "members"],
      ["Settings", "settings"],
    ]);
  });

  it("stand in the phone's More menu too, and on the button that opens it", async () => {
    stubApi();
    const { host } = await openApp("/w/w1");
    const more = host.querySelector('[data-testid="nav-more"]') as HTMLElement;
    expect(more.querySelector('svg[data-icon="more"]')).not.toBeNull();
    press(more, "Enter");
    await settle();
    for (const item of document.querySelectorAll('[role="menuitem"]'))
      expect(item.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
  });
});

describe("a group's name in the menu", () => {
  it("is written at 14 px or more, at 500", async () => {
    stubApi();
    const { host } = await openApp("/w/w1");
    const group = nav(host).querySelector('[role="group"] span') as HTMLElement;
    for (const part of ["text-sm", "font-medium"]) expect(group.classList).toContain(part);
    press(host.querySelector('[data-testid="nav-more"]') as HTMLElement, "Enter");
    await settle();
    const header = document.querySelector('[role="menu"] header') as HTMLElement;
    for (const part of ["text-sm", "font-medium"]) expect(header.classList).toContain(part);
  });
});
