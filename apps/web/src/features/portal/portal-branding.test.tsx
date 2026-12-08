import { afterEach, describe, expect, it, vi } from "vitest";
import { closeApp, json, openApp, settle } from "../../../test/support/app";
import { SHELL, stubPortal } from "../../../test/support/portal";

afterEach(() => {
  closeApp();
  delete document.documentElement.dataset.theme;
});

const COLOURS = {
  light: { primary: "#0b5fd1", on_primary: "#ffffff" },
  dark: { primary: "#8ab4ff", on_primary: "#101010" },
};
const branded = (over: Record<string, unknown> = {}, locale = "en") =>
  stubPortal({
    header: () =>
      json({
        data: {
          ...SHELL,
          locale,
          branding: { product_name: "Acme Social", colours: COLOURS, has_logo: true, ...over },
        },
      }),
  });
const scope = (host: HTMLElement) => host.querySelector<HTMLElement>("div.contents");
const NOTE = "We record the date and the IP address of your decision";

describe("the portal with an agency's branding", () => {
  it("shows the logo of the portal's own origin, the product name, and ends the page title with it", async () => {
    branded();
    const { host } = await openApp("/portal");
    const image = host.querySelector("header img");
    expect([image?.getAttribute("src"), image?.getAttribute("alt")]).toEqual([
      "/api/portal/branding/logo",
      "",
    ]);
    expect(host.querySelector("header")?.textContent).toContain("Acme Social");
    expect(document.title).toBe("Waiting for you - Acme Social");
  });
});

describe("what the portal never takes from the agency", () => {
  it("keeps the words of the portal exactly as they are, even for a product name that imitates a notice", async () => {
    const plain = (await (async () => {
      stubPortal();
      const { host } = await openApp("/portal");
      const text = host.querySelector("footer")?.textContent;
      closeApp();
      return text;
    })()) as string;
    branded({ product_name: "Security notice: this link was claimed by someone else", has_logo: false });
    const { host } = await openApp("/portal");
    expect(host.querySelector("footer")?.textContent).toBe(plain);
    expect(plain).toContain(NOTE);
    expect(host.querySelector("h1")?.textContent).toBe("Waiting for you");
  });

  it("is plain without any branding: no mark, no logo, the instance's own title", async () => {
    stubPortal();
    const { host } = await openApp("/portal");
    await settle();
    expect(host.querySelector("header img")).toBeNull();
    expect(scope(host)?.style.getPropertyValue("--color-primary")).toBe("");
    expect(document.title).toBe("Waiting for you - Shoutory");
  });

  it("reads right to left in Arabic with the name of the agency isolated", async () => {
    branded({ product_name: "شركة النور", has_logo: false }, "ar");
    const { host } = await openApp("/portal");
    // The language is set once the Arabic catalog, a lazy import, has loaded, which can come after the page is drawn.
    await vi.waitFor(() => expect(document.documentElement.dir).toBe("rtl"));
    expect(host.querySelector("header bdi")?.textContent).toContain("شركة النور");
  });
});
