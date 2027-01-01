import { afterEach, describe, expect, it } from "vitest";
import {
  click,
  closeApp,
  type Organization,
  openAdmin,
  openApp,
  pageOf,
  press,
  settle,
  stubApi,
  WORKSPACES,
} from "../../test/support/app";

afterEach(closeApp);

const PERSONAL: Organization = { id: "o1", name: "Me", slug: "me", type: "personal", org_role: "owner" };
const personal = {
  organizations: pageOf([PERSONAL]),
  workspaces: pageOf(WORKSPACES.slice(0, 1).map((w) => ({ ...w, organization_type: "personal" }))),
};

const rail = (host: ParentNode) => host.querySelector('nav[aria-label="Main navigation"]') as HTMLElement;
const names = (within: ParentNode) => [...within.querySelectorAll("a")].map((link) => link.textContent);
const tabs = (host: ParentNode, label: string) => host.querySelector(`nav[aria-label="${label}"]`);
const current = (within: ParentNode) =>
  [...within.querySelectorAll("a[aria-current]")].map((link) => link.textContent);

describe("the menu has one place for every page", () => {
  it.each([
    [
      "an agency workspace",
      {},
      ["New post", "Home", "Calendar", "Posts", "Queues", "Campaigns", "Media", "Ideas"].concat([
        "All clients",
        "Approvals",
        "Share links",
        "Channels",
        "Members",
        "Settings",
      ]),
    ],
    [
      "a personal workspace",
      personal,
      ["New post", "Home", "Calendar", "Posts", "Queues", "Campaigns", "Media", "Ideas"].concat([
        "Channels",
        "Settings",
      ]),
    ],
  ])("%s", async (_name, api, expected) => {
    stubApi(api);
    const { host } = await openApp("/w/w1");
    expect(names(rail(host))).toEqual(expected);
  });
});

describe("the pages inside a menu item", () => {
  it.each([
    ["/w/w1/posts", "Posts", ["Posts", "Board"], "Posts"],
    ["/w/w1/board", "Posts", ["Posts", "Board"], "Board"],
    ["/w/w1/evergreen", "Queues", ["Queues", "Recurring posts", "Evergreen", "Feeds"], "Evergreen"],
    ["/w/w1/labels", "Campaigns", ["Campaigns", "Labels", "UTM presets"], "Labels"],
    ["/w/w1/settings/roles", "Members", ["Members", "Roles"], "Roles"],
  ])("%s shows the tabs of %s, and the menu marks it", async (path, item, expected, here) => {
    stubApi();
    const { host } = await openApp(path);
    const inside = tabs(host, item) as HTMLElement;
    expect(names(inside)).toEqual(expected);
    expect(current(inside)).toEqual([here]);
    expect(current(rail(host))).toEqual([item]);
  });

  it("lists the settings pages inside Settings", async () => {
    stubApi();
    const { host } = await openApp("/w/w1/settings/general");
    expect(names(tabs(host, "Settings") as HTMLElement)).toEqual([
      "General",
      "Client branding",
      "Link shortener",
      "Developers",
      "API keys",
      "OAuth apps",
      "Webhooks",
      "Agents and AI",
      "Request log",
      "Audit log",
      "Data export",
      "Delete workspace",
    ]);
  });

  it.each([
    ["/w/w1/import", "Posts"],
    ["/w/w1/settings/approval-policy", "Approvals"],
  ])("%s, reached from a button, keeps %s marked", async (path, item) => {
    stubApi();
    const { host } = await openApp(path);
    expect(current(rail(host))).toEqual([item]);
  });

  it.each([
    ["/w/w1/posts", "/w/w1/import", "Import"],
    ["/w/w1/approvals", "/w/w1/settings/approval-policy", "Approval policy"],
  ])("%s has a button to %s", async (path, to, words) => {
    stubApi();
    const { host } = await openApp(path);
    const link = host.querySelector(`main a[href="${to}"]`);
    expect(link?.textContent).toBe(words);
  });
});

describe("notifications", () => {
  it("are behind the bell alone", async () => {
    stubApi();
    const { host } = await openApp("/w/w1");
    expect(rail(host).querySelector('a[href="/w/w1/notifications"]')).toBeNull();
    expect(host.querySelector('header [data-testid="bell"]')).not.toBeNull();
  });
});

describe("the operator's Admin", () => {
  it("is in the account menu, not the menu", async () => {
    const { host } = await openAdmin("/w/w1");
    expect(rail(host).querySelector('a[href="/admin"]')).toBeNull();
    click(host.querySelector('[data-testid="account-menu"]') as HTMLElement);
    await settle();
    expect(document.querySelector('[role="dialog"] a[href="/admin"]')?.textContent).toBe("Admin");
  });
});

const offered = async (host: ParentNode) => {
  press(host.querySelector('header input[role="combobox"]') as HTMLElement, "ArrowDown");
  await settle();
  return [...document.querySelectorAll('[role="option"]')].map((option) => option.textContent);
};
const ORG_PAGES = [
  "Clients",
  "Organization members",
  "Organization audit log",
  "AI keys",
  "Company sign-in",
  "Branding",
  "Billing",
  "Organization data",
];

describe("the switcher holds the organization's pages", () => {
  it("lists them for an owner, after the workspaces, and opens one", async () => {
    stubApi();
    const { host, router } = await openApp("/w/w1");
    expect(await offered(host)).toEqual(["Acme One", "Acme Two", "Beta Main", ...ORG_PAGES]);
    const billing = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (option) => option.textContent === "Billing",
    );
    click(billing as HTMLElement);
    await settle();
    expect(router.state.location.pathname).toBe("/o/o1/billing");
  });

  it("is there for an agency with one workspace", async () => {
    stubApi({ workspaces: pageOf([WORKSPACES[0]]) });
    const { host } = await openApp("/w/w1");
    expect(await offered(host)).toEqual(["Acme One", ...ORG_PAGES]);
  });
});
