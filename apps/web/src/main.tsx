import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app.js";
import { CatalogFallback } from "./i18n/catalog-fallback.js";
import { activateLocale, detectLocale, type Locale, storedLocale } from "./i18n/i18n.js";
import "./index.css";
import { AriaLocale } from "./ui/localized.js";

// A face is fetched when the first line set in it is laid out, which is after the data has drawn the screen: it then
// replaces its stand-in and moves every line. The faces the page's text uses start downloading with the page instead,
// each with a sample of the script it covers, as a face with a unicode range loads only for text in that range.
// The weights the styles ask for are 400 (text), 500 (`font-medium`) and 700 (`strong` and table headings, which the
// 600 face of the Latin family answers). The Arabic family is for Arabic pages only; the heading family is one file.
const WEIGHTS = [400, 500, 700];
function startFonts(locale: Locale): void {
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

const root = document.getElementById("root");
if (!root) throw new Error("index.html has no #root element");
const locale = detectLocale(storedLocale(), navigator.languages);
startFonts(locale);
// A catalog that fails to load shows the fixed-English fallback; the page already has its lang and dir (bootstrap).
const loaded = await activateLocale(locale).then(
  () => true,
  () => false,
);
createRoot(root).render(
  <StrictMode>
    {loaded ? (
      <I18nProvider i18n={i18n}>
        <AriaLocale>
          <App />
        </AriaLocale>
      </I18nProvider>
    ) : (
      <CatalogFallback />
    )}
  </StrictMode>,
);
