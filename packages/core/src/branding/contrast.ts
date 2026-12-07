// WCAG 2.2 relative luminance and contrast ratio (https://www.w3.org/TR/WCAG22/#dfn-relative-luminance and
// #dfn-contrast-ratio).
const THEMES = ["light", "dark"] as const;
export type Theme = (typeof THEMES)[number];

/** The page ground each theme draws on; the web token file must carry the same two values. */
export const PAGE_BACKGROUND: Readonly<Record<Theme, string>> = { light: "#f4f1ea", dark: "#141311" };

export const HEX_COLOR = /^#[0-9a-f]{6}$/;

/** Text on the primary colour is read, so it needs the text minimum. */
const TEXT_MINIMUM = 4.5;
/** The focus ring is the primary colour against the page: a non-text mark, so the lower minimum. */
const FOCUS_MINIMUM = 3;

function channels(hex: string): [number, number, number] {
  if (!HEX_COLOR.test(hex)) throw new RangeError("a colour is a lower-case six digit hex value");
  return [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16) / 255) as [number, number, number];
}

function luminance(hex: string): number {
  const [r, g, b] = channels(hex).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)) as [
    number,
    number,
    number,
  ];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(a: string, b: string): number {
  const [la, lb] = [luminance(a), luminance(b)];
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

interface BrandColors {
  readonly primary: string;
  readonly onPrimary: string;
}

interface BrandFailure {
  readonly theme: Theme;
  readonly pair: "on_primary" | "focus_ring";
  readonly ratio: number;
  readonly minimum: number;
}

/** Every pair of the brand colours that is below its minimum, so a refusal can name each one. */
export function brandFailures(brand: Readonly<Record<Theme, BrandColors>>): BrandFailure[] {
  return THEMES.flatMap((theme) => {
    const { primary, onPrimary } = brand[theme];
    const checks = [
      { pair: "on_primary", ratio: contrastRatio(onPrimary, primary), minimum: TEXT_MINIMUM },
      { pair: "focus_ring", ratio: contrastRatio(primary, PAGE_BACKGROUND[theme]), minimum: FOCUS_MINIMUM },
    ] as const;
    return checks.filter((check) => check.ratio < check.minimum).map((check) => ({ theme, ...check }));
  });
}
