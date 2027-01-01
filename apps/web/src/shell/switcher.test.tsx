import { afterEach, describe, expect, it } from "vitest";
import {
  byText,
  click,
  closeApp,
  combobox,
  json,
  ORGS,
  type Organization,
  openApp,
  pagesOf,
  press,
  stubApi,
  WORKSPACES,
  type Workspace,
} from "../../test/support/app";

afterEach(closeApp);

const page = (rows: unknown[]) => () => json({ data: rows, meta: { next_cursor: null } });
const PERSONAL: Organization = { id: "o1", name: "Me", slug: "me", type: "personal", org_role: "owner" };
const options = () => [...document.querySelectorAll('[role="option"]')].map((option) => option.textContent);
const openList = (input: HTMLInputElement) => press(input, "ArrowDown");

const has = (host: Element, name: string) =>
  [...host.querySelectorAll('input[role="combobox"]')].some((input) =>
    (input.getAttribute("aria-labelledby") ?? "")
      .split(" ")
      .some((id) => document.getElementById(id)?.textContent?.includes(name)),
  );

describe("a workspace list longer than one page", () => {
  it("a workspace past the first 100 opens and is listed", async () => {
    const many = Array.from({ length: 150 }, (_, n) => ({
      ...WORKSPACES[0],
      id: `wp${n}`,
      name: `Paged ${n}`,
      slug: `paged-${n}`,
    }));
    stubApi({ workspaces: pagesOf(many.slice(0, 100), many.slice(100)) });
    const { host } = await openApp("/w/wp149");
    openList(combobox(host, "Workspace"));
    expect(options().filter((name) => name?.startsWith("Paged "))).toHaveLength(150);
    expect(options()).toContain("Paged 149");
  });
});

describe("an archived workspace in the switcher", () => {
  it("stays in the list, marked Archived", async () => {
    const rows = WORKSPACES.map((w) =>
      w.id === "w2" ? { ...w, archived_at: "2026-11-25T10:00:00.000Z" } : w,
    );
    stubApi({ workspaces: page(rows) });
    const { host } = await openApp("/w/w1");
    openList(combobox(host, "Workspace"));
    expect(options().slice(0, 3)).toEqual(["Acme One", "Acme Two (Archived)", "Beta Main"]);
  });
});

describe("the one switcher", () => {
  it.each<[string, Organization[], Workspace[], boolean]>([
    ["an agency with two workspaces", ORGS, WORKSPACES.slice(0, 2), true],
    // The organization's pages are something to switch to.
    ["an agency with one workspace", [ORGS[0] as Organization], WORKSPACES.slice(0, 1), true],
    [
      "a personal organization with two workspaces",
      [PERSONAL],
      WORKSPACES.slice(0, 2).map((w) => ({
        ...w,
        organization_id: "o1",
        organization_type: "personal" as const,
      })),
      true,
    ],
    ["a personal organization with one workspace", [PERSONAL], WORKSPACES.slice(0, 1), false],
  ])("%s", async (_name, orgs, workspaces, shown) => {
    stubApi({ organizations: page(orgs), workspaces: page(workspaces) });
    const { host } = await openApp("/w/w1");
    expect(has(host, "Workspace")).toBe(shown);
    expect(has(host, "Organization")).toBe(false);
  });

  it("lists every workspace under its organization and navigates on choosing one", async () => {
    stubApi();
    const { host, router } = await openApp("/w/w1");
    openList(combobox(host, "Workspace"));
    expect(options().slice(0, 3)).toEqual(["Acme One", "Acme Two", "Beta Main"]);
    expect([...document.querySelectorAll('[role="listbox"] header')].map((one) => one.textContent)).toEqual([
      "Acme Agency",
      "Beta Team",
      "Organization",
    ]);
    click(byText(document.body, '[role="option"]', "Beta Main"));
    expect(router.state.location.pathname).toBe("/w/w3");
  });
});
