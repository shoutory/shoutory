import { useLingui } from "@lingui/react/macro";
import type { BrandingView } from "@shoutory/core/portal/view-model";
import { createContext, type ReactNode, useContext, useEffect, useRef } from "react";
import { setSiteName } from "../page-title";
import { DirText } from "./dir-text";

// The agency's look on a page its client reads: a product name, a logo served by the page's own origin, and the primary
// colour tokens. The tokens are set one by one on an element's style object, which a policy of `style-src 'self'` allows
// (a style attribute or a style element would not be), and are set again when the theme changes.
type BrandColours = NonNullable<BrandingView["colours"]>;
type Theme = "light" | "dark";

const TOKENS: readonly (readonly [string, "primary" | "on_primary"])[] = [
  ["--color-primary", "primary"],
  ["--color-on-primary", "on_primary"],
  ["--color-focus", "primary"],
];

const themeOf = (): Theme => (document.documentElement.dataset.theme === "dark" ? "dark" : "light");

function applyBrandTokens(element: HTMLElement, colours: BrandColours | null): void {
  const set = colours?.[themeOf()];
  for (const [name, role] of TOKENS) {
    if (set === undefined) element.style.removeProperty(name);
    else element.style.setProperty(name, set[role]);
  }
}

/** A box that lays the brand colours over everything inside it, for as long as the page is in either theme. */
export function BrandScope({ colours, children }: { colours: BrandColours | null; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = box.current;
    if (element === null) return;
    applyBrandTokens(element, colours);
    const watch = new MutationObserver(() => applyBrandTokens(element, colours));
    watch.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => watch.disconnect();
  }, [colours]);
  return (
    <div ref={box} className="contents">
      {children}
    </div>
  );
}

const BrandContext = createContext<{ view: BrandingView; logo: string } | null>(null);

export function BrandProvider({
  view,
  logo,
  children,
}: {
  view: BrandingView;
  /** The path of the logo of the session that reads this page. */
  logo: string;
  children: ReactNode;
}) {
  useBrandTitle(view.product_name);
  return (
    <BrandContext value={{ view, logo }}>
      <BrandScope colours={view.colours}>{children}</BrandScope>
    </BrandContext>
  );
}

/** The product name and the logo of the agency; the instance's own name when the agency set neither. */
export function BrandMark({ fallback }: { fallback: ReactNode }) {
  const { t } = useLingui();
  const brand = useContext(BrandContext);
  const name = brand?.view.product_name ?? null;
  const hasLogo = brand?.view.has_logo === true;
  if (brand === null || (name === null && !hasLogo)) {
    if (fallback === null) return null;
    return (
      <span translate="no" className="font-heading text-lg">
        {fallback}
      </span>
    );
  }
  return (
    <span className="flex items-center gap-3 font-heading text-lg" data-testid="brand-mark">
      {hasLogo ? (
        <img
          src={brand.logo}
          alt={name === null ? t({ id: "brand.logo_alt", message: "Agency logo" }) : ""}
          width={160}
          height={40}
          className="h-10 w-40 object-contain object-start"
        />
      ) : null}
      {name === null ? null : <DirText>{name}</DirText>}
    </span>
  );
}

/** The page title ends with the agency's product name for as long as a branded page is open. */
function useBrandTitle(name: string | null): void {
  useEffect(() => {
    setSiteName(name);
    return () => setSiteName(null);
  }, [name]);
}
