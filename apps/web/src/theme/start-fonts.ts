import type { Locale } from "../i18n/i18n.js";

// A face is fetched when the first line set in it is laid out, which is after the data has drawn the screen: it then
// replaces its stand-in. The faces a first screen draws with start downloading with the page instead, each with a sample
// of the script it covers, as a face with a unicode range loads only for text in that range.
// Text is 400 and `font-medium` 500. The bold face (`strong` and table headings) is not fetched ahead: few first screens
// draw with it, its late arrival moved nothing in a throttled lab, and fetching it held every page back. The Arabic
// family is for Arabic pages only; the heading family is one file.
const WEIGHTS = [400, 500];

export function startFonts(locale: Locale): void {
  const faces: [string, string][] = [
    ['400 1em "Bricolage Grotesque Variable"', "A"],
    ...WEIGHTS.map((weight): [string, string] => [`${weight} 1em "IBM Plex Sans"`, "A"]),
    ...(locale === "ar"
      ? WEIGHTS.map((weight): [string, string] => [`${weight} 1em "IBM Plex Sans Arabic"`, "ا"])
      : []),
  ];
  // A face that fails to load leaves its stand-in on screen, which is a working page.
  void Promise.allSettled(faces.map(([face, sample]) => document.fonts.load(face, sample)));
}
