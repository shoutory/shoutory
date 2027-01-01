import { afterEach, describe, expect, it } from "vitest";
import {
  closeApp,
  type Organization,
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
    ["an agency workspace", {}, ["Today", "Publishing", "Library", "Clients", "Workspace", "Organization"]],
    ["a personal workspace", personal, ["Today", "Publishing", "Library", "Workspace"]],
  ])("%s has these groups", async (_name, api, expected) => {
    stubApi(api);
    const { host } = await openApp("/w/w1");
    expect(groups(host).map(heading)).toEqual(expected);
  });

  it("puts each page in its group", async () => {
    stubApi();
    const { host } = await openApp("/w/w1");
    expect(namesIn(host, "Today")).toEqual(["Home", "Calendar", "Board"]);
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
    const { host } = await openApp("/w/w1/labels");
    const current = [...nav(host).querySelectorAll('a[aria-current="page"]')];
    expect(current.map((link) => link.textContent)).toEqual(["Labels"]);
    for (const part of ["bg-surface-2", "border-border-control", "font-semibold"])
      expect(current[0]?.className).toContain(`aria-[current=page]:${part}`);
    expect(current[0]?.className).not.toContain("link");
  });
});
