import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { BrandMark, BrandProvider, BrandScope } from "./brand";

const COLOURS = {
  light: { primary: "#0b5fd1", on_primary: "#ffffff" },
  dark: { primary: "#8ab4ff", on_primary: "#101010" },
};
const VIEW = { product_name: "Acme Social", colours: COLOURS, has_logo: true };

afterEach(() => {
  document.body.replaceChildren();
  delete document.documentElement.dataset.theme;
});

const roots = new Map<HTMLElement, Root>();
function rerender(host: HTMLElement, element: React.ReactElement): void {
  const root = roots.get(host) ?? createRoot(host);
  roots.set(host, root);
  act(() => root.render(<I18nProvider i18n={i18n}>{element}</I18nProvider>));
}
function render(element: React.ReactElement): HTMLElement {
  i18n.load("en", {});
  i18n.activate("en");
  const host = document.createElement("div");
  document.body.append(host);
  rerender(host, element);
  return host;
}
const tokensOf = (element: HTMLElement) =>
  ["--color-primary", "--color-on-primary", "--color-focus"].map((name) =>
    element.style.getPropertyValue(name),
  );

describe("the brand tokens", () => {
  it.each([
    ["light", ["#0b5fd1", "#ffffff", "#0b5fd1"]],
    ["dark", ["#8ab4ff", "#101010", "#8ab4ff"]],
  ] as const)(
    "take the colours of the %s theme, the focus ring being the primary colour",
    (theme, expected) => {
      document.documentElement.dataset.theme = theme;
      const host = render(<BrandScope colours={COLOURS}>x</BrandScope>);
      expect(tokensOf(host.firstElementChild as HTMLElement)).toEqual(expected);
    },
  );

  it("are removed when the agency has no colours, leaving the instance's own", () => {
    const host = render(<BrandScope colours={COLOURS}>x</BrandScope>);
    rerender(host, <BrandScope colours={null}>x</BrandScope>);
    expect(tokensOf(host.firstElementChild as HTMLElement)).toEqual(["", "", ""]);
  });

  it("are set on the style object of the scope, and follow a change of theme", async () => {
    document.documentElement.dataset.theme = "light";
    const host = render(
      <BrandScope colours={COLOURS}>
        <span>inside</span>
      </BrandScope>,
    );
    const scope = host.firstElementChild as HTMLElement;
    expect(tokensOf(scope)[0]).toBe("#0b5fd1");
    await act(async () => {
      document.documentElement.dataset.theme = "dark";
    });
    expect(tokensOf(scope)[0]).toBe("#8ab4ff");
  });
});

describe("the brand mark", () => {
  it.each([
    ["with the product name beside it, is not described again", "Acme Social", ""],
    ["alone, is described as the agency's logo", null, "Agency logo"],
  ])("shows the logo of the page's own origin, which %s", (_what, name, alt) => {
    const host = render(
      <BrandProvider view={{ ...VIEW, product_name: name }} logo="/api/portal/branding/logo">
        <BrandMark fallback="Shoutory" />
      </BrandProvider>,
    );
    const image = host.querySelector("img");
    expect([
      image?.getAttribute("src"),
      image?.getAttribute("alt"),
      image?.getAttribute("width"),
      image?.getAttribute("height"),
    ]).toEqual(["/api/portal/branding/logo", alt, "160", "40"]);
    expect(host.textContent).toContain(name ?? "");
  });

  it("shows a product name with markup as the text it is", () => {
    const markup = "<img src=x onerror=alert(1)> & 'q'";
    const host = render(
      <BrandProvider view={{ ...VIEW, product_name: markup, has_logo: false }} logo="/x">
        <BrandMark fallback="Shoutory" />
      </BrandProvider>,
    );
    expect(host.querySelector("img")).toBeNull();
    expect(host.textContent).toContain(markup);
  });

  it("sizes the logo by its height with a width cap, and has no object-start class", () => {
    const host = render(
      <BrandProvider view={VIEW} logo="/api/portal/branding/logo">
        <BrandMark fallback="Shoutory" />
      </BrandProvider>,
    );
    const classes = (host.querySelector("img")?.getAttribute("class") ?? "").split(/\s+/);
    expect(classes).toEqual(expect.arrayContaining(["h-10", "w-auto", "max-w-40"]));
    expect(classes).not.toContain("object-start");
    expect(classes).not.toContain("w-40");
  });

  it("shows the fallback, or nothing for a null fallback, when the agency set neither a name nor a logo", () => {
    const bare = { product_name: null, colours: null, has_logo: false };
    const withFallback = render(
      <BrandProvider view={bare} logo="/x">
        <BrandMark fallback="Shoutory" />
      </BrandProvider>,
    );
    const without = render(
      <BrandProvider view={bare} logo="/x">
        <BrandMark fallback={null} />
      </BrandProvider>,
    );
    expect([withFallback.textContent, without.textContent]).toEqual(["Shoutory", ""]);
  });
});
