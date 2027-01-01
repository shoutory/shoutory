import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { click, closeApp, openApp, settle, stubApi } from "../../test/support/app";

afterEach(closeApp);

const main = (host: ParentNode) => host.querySelector("main") as HTMLElement;
const tabs = (host: ParentNode) => main(host).querySelector("nav") as HTMLElement;

describe("the head of a page", () => {
  it("stands first in the page, and the section's tabs under it", async () => {
    stubApi();
    const { host } = await openApp("/w/w1/settings/members");
    const title = main(host).querySelector("h1") as HTMLElement;
    expect(title.textContent).toBe("Members");
    for (const part of ["font-heading", "text-2xl"]) expect(title.classList).toContain(part);
    expect(title.compareDocumentPosition(tabs(host)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  // A tab that the keyboard pressed keeps the focus: the tabs are not drawn again with each page's title.
  it("leaves the tabs in place from one page of a section to the next", async () => {
    stubApi();
    const { host } = await openApp("/w/w1/settings/members");
    const before = tabs(host);
    click(host.querySelector('[data-testid="tab-roles"]') as HTMLElement);
    await settle();
    expect(main(host).querySelector("h1")?.textContent).toBe("Roles");
    expect(tabs(host)).toBe(before);
    expect(main(host).querySelectorAll("h1")).toHaveLength(1);
  });

  it("holds the page's main action at the end of the title's row", async () => {
    stubApi();
    const { host } = await openApp("/w/w1/settings/members");
    const row = main(host).querySelector("h1")?.parentElement;
    expect(row?.querySelector('[data-testid="invite-open"]')).not.toBeNull();
    for (const part of ["justify-between", "items-center"]) expect(row?.classList).toContain(part);
  });

  it("pads the page 16, 24 and 32, sets 24 between its sections and holds it to 1280", async () => {
    stubApi();
    const { host } = await openApp("/w/w1/settings/members");
    for (const part of ["px-4", "md:px-6", "xl:px-8", "gap-6", "max-w-7xl"])
      expect(main(host).classList).toContain(part);
  });
});

// The screens a person reaches without signing in, and the first steps, have heads of their own.
const OWN_HEAD = /^(?:auth|onboarding|i18n|pages)\/|^features\/(?:portal|share)\/|^ui\/page-head/;

describe("every screen of a signed-in person", () => {
  it("draws its title by the shared head", () => {
    const source = join(import.meta.dirname, "..");
    const drawn = readdirSync(source, { recursive: true, encoding: "utf8" })
      .map((name) => name.replaceAll("\\", "/"))
      .filter((name) => name.endsWith(".tsx") && !name.includes(".test.") && !OWN_HEAD.test(name))
      .filter((name) => /<h1\b/.test(readFileSync(join(source, name), "utf8")));
    expect(drawn).toEqual([]);
  });
});
