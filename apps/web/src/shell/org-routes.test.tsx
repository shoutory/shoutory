import { afterEach, describe, expect, it } from "vitest";
import {
  byText,
  closeApp,
  type Organization,
  openApp,
  openSwitcher,
  pageOf as page,
  stubApi,
  switcherPage,
  WORKSPACES,
} from "../../test/support/app";

afterEach(closeApp);

const PERSONAL: Organization = { id: "o1", name: "Me", slug: "me", type: "personal", org_role: "owner" };
const personal = {
  organizations: page([PERSONAL]),
  workspaces: page(WORKSPACES.slice(0, 1).map((w) => ({ ...w, organization_type: "personal" }))),
};
// A member of one workspace only: its organization is not in their organization list.
const workspaceOnly = {
  organizations: page([]),
  workspaces: page([{ ...WORKSPACES[0], role: "editor", organization_type: "team" }]),
};
const ORG_ADMIN: Organization = {
  id: "o1",
  name: "Beta Team",
  slug: "beta",
  type: "team",
  org_role: "admin",
};
const NO_ACCESS = "You cannot open this workspace";
const linkTo = (host: ParentNode, href: string) => host.querySelector(`nav a[href="${href}"]`);

describe("the organization and settings routes", () => {
  it.each([
    ["an unknown organization's clients", "/o/zzz/clients", {}],
    ["an unknown organization's billing", "/o/zzz/billing", {}],
    ["an unknown workspace's general settings", "/w/zzz/settings/general", {}, NO_ACCESS],
    ["a personal organization's clients", "/o/o1/clients", personal],
    ["an unknown workspace's members", "/w/zzz/settings/members", {}, NO_ACCESS],
    ["a personal organization's members", "/w/w1/settings/members", personal],
    ["a personal organization's client branding", "/w/w1/settings/branding", personal],
    ["the clients of an organization a workspace-only member is not in", "/o/o1/clients", workspaceOnly],
    ["the billing of an organization a workspace-only member is not in", "/o/o1/billing", workspaceOnly],
  ])("%s open the not-found page and make no call", async (_name, path, api, heading = "Page not found") => {
    const stub = stubApi(api);
    const { host } = await openApp(path);
    expect(host.querySelector("h1")?.textContent).toBe(heading);
    // The bell of the top bar reads its own count in any workspace of the person; the page behind it reads nothing.
    const detail = /\/api\/v1\/(workspaces|organizations)\/[^/?]/;
    const bell = /\/notifications\/count$/;
    expect(stub.mock.calls.filter(([url]) => detail.test(url) && !bell.test(url))).toEqual([]);
  });
});

// The organization's pages are in the switcher; a person with nowhere else to go has no list to open.
const inSwitcher = async (host: ParentNode, key: string) => {
  if (!host.querySelector('header [data-testid="switcher-workspace"]')) return null;
  if (!document.querySelector('[role="option"]')) await openSwitcher();
  return switcherPage(key)?.textContent ?? null;
};

describe("the menu and the switcher", () => {
  it.each([
    ["an agency workspace shows Clients, Billing, Members and Settings", {}, true, true],
    ["a personal organization keeps only Settings", personal, false, false],
    ["a workspace-only member keeps Members but no organization links", workspaceOnly, false, true],
  ])("%s", async (_name, api, org, members) => {
    stubApi(api);
    const { host } = await openApp("/w/w1");
    expect(linkTo(host, "/w/w1/settings/general")?.textContent).toBe("Settings");
    expect(linkTo(host, "/w/w1/settings/members")?.textContent ?? null).toBe(members ? "Members" : null);
    expect(await inSwitcher(host, "clients")).toBe(org ? "Clients" : null);
    expect(await inSwitcher(host, "billing")).toBe(org ? "Billing" : null);
  });
});

describe("the organization audit log in the switcher (O-09)", () => {
  const asMember = {
    organizations: page([
      { id: "o1", name: "Acme Agency", slug: "acme", type: "agency", org_role: "member" },
    ]),
  };
  it.each([
    ["an owner of an agency organization", {}, "Organization audit log"],
    [
      "an admin of a team organization",
      { organizations: page([{ ...ORG_ADMIN }]) },
      "Organization audit log",
    ],
    ["a plain member of the organization", asMember, null],
    ["a personal organization", personal, null],
    ["a workspace-only member", workspaceOnly, null],
  ])("%s", async (_name, api, label) => {
    stubApi(api);
    const { host } = await openApp("/w/w1");
    expect(await inSwitcher(host, "org-audit")).toBe(label);
  });
});

describe("a member of one workspace only", () => {
  it("opens Members with the permission note and Leave, not the not-found page", async () => {
    stubApi(workspaceOnly);
    const { host } = await openApp("/w/w1/settings/members");
    expect(host.querySelector("h1")?.textContent).toBe("Members");
    expect(host.textContent).toMatch(/need the admin role/i);
    expect(byText(host, "button", "Leave workspace")).toBeTruthy();
  });
});
