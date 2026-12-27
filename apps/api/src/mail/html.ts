import { MAIL_HTML } from "./html.generated.js";
import type { MailLocale } from "./templates.js";

// The HTML part of a mail is the HTML built for its template and language, with each paragraph of its text in a slot, its
// link in the link and a value isolated for mixed direction in a `bdi`. Everything that comes from the text is
// HTML-escaped before it is placed, so a name can never add markup.
const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
const escaped = (value: string): string => value.replaceAll(/[&<>"']/g, (char) => ESCAPES[char] ?? char);

const FSI = String.fromCodePoint(0x2068);
const PDI = String.fromCodePoint(0x2069);
const ISOLATED = new RegExp(`${FSI}(.*?)${PDI}`, "gs");

const slotOf = (raw: string): string =>
  escaped(raw).replaceAll(ISOLATED, "<bdi>$1</bdi>").replaceAll("\n", "<br>");

/** The look an agency gives a mail for its client; the plain text and the subject never take any of it. */
interface MailBrand {
  readonly accent: string | null;
  readonly name: string | null;
  readonly logo: boolean;
}

// The logo is an attachment of the mail itself that the HTML names by this content id; no URL is ever sent.
export const LOGO_CID = "brand-logo@shoutory";
const NEUTRAL_ACCENT = "#18181b";
const HEX = /^#[0-9a-f]{6}$/;

const header = (brand: MailBrand | undefined): string => {
  const image = brand?.logo
    ? `<img src="cid:${LOGO_CID}" alt="${escaped(brand.name ?? "")}" height="40" style="display:block;height:40px;width:auto;margin:0 0 8px">`
    : "";
  const name = brand?.name ? `<bdi style="font-weight:600">${escaped(brand.name)}</bdi>` : "";
  return image === "" && name === "" ? "" : `<div style="padding:16px 24px 0">${image}${name}</div>`;
};

const LINK_PARAGRAPH = /<p [^>]*><a href="\{\{link\}\}"[^>]*>\{\{link\}\}<\/a><\/p>/;

/** The HTML part of a mail, or nothing for a template that was not built. */
export function mailHtml(
  template: string,
  locale: MailLocale,
  subject: string,
  text: string,
  link: string,
  brand?: MailBrand,
): string | undefined {
  const built = MAIL_HTML[template]?.[locale];
  if (built === undefined) return undefined;
  const paragraphs = text
    .trim()
    .split(/\n{2,}/)
    .filter((paragraph) => link === "" || paragraph !== link);
  // A text with more paragraphs than the built layout joins the rest into the last slot.
  const kept = paragraphs.slice(0, Math.max(built.slots - 1, 0));
  const last = paragraphs.slice(kept.length).map(slotOf).join("<br><br>");
  const accent = brand?.accent != null && HEX.test(brand.accent) ? brand.accent : NEUTRAL_ACCENT;
  const fill: Record<string, string> = {
    subject: escaped(subject),
    link: escaped(link),
    accent,
    brand: header(brand),
  };
  for (let at = 0; at < built.slots; at += 1) {
    fill[`p${at}`] = at < kept.length ? slotOf(kept[at] ?? "") : at === built.slots - 1 ? last : "";
  }
  // A row with nothing to link leaves the link's paragraph out.
  const layout = link === "" ? built.html.replace(LINK_PARAGRAPH, "") : built.html;
  // One pass, so a value that looks like a placeholder is never filled a second time.
  return layout.replaceAll(
    /\{\{(subject|link|accent|brand|p\d+)\}\}/g,
    (_, name: string) => fill[name] ?? "",
  );
}
