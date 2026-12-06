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

/** The HTML part of a mail, or nothing for a template that was not built. */
export function mailHtml(
  template: string,
  locale: MailLocale,
  subject: string,
  text: string,
  link: string,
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
  const fill: Record<string, string> = { subject: escaped(subject), link: escaped(link) };
  for (let at = 0; at < built.slots; at += 1) {
    fill[`p${at}`] = at < kept.length ? slotOf(kept[at] ?? "") : at === built.slots - 1 ? last : "";
  }
  // One pass, so a value that looks like a placeholder is never filled a second time.
  return built.html.replaceAll(/\{\{(subject|link|p\d+)\}\}/g, (_, name: string) => fill[name] ?? "");
}
