import { describe, expect, it } from "vitest";
import { MAIL_HTML } from "./html.generated.js";
import { mailHtml } from "./html.js";
import { MAIL_LOCALES, TEMPLATES } from "./templates.js";

const FSI = String.fromCodePoint(0x2068);
const PDI = String.fromCodePoint(0x2069);
const LINK = "https://app.example.test/x?a=1&b=2";
const DIRECTIONS = { en: "ltr", ar: "rtl" } as const;

// One variable set that fits each family of template; the build uses the same list to learn each mail's layout.
const SAMPLES = [
  { level: "7d", name: "Shop", days: 7 },
  { total: 1, groups: { post_failed: 1 } },
  { workspaceName: "Team", role: "editor" },
  { event: "factor_added" },
  {},
];
const paragraphsOf = (text: string) => text.trim().split(/\n{2,}/);

const CELLS = Object.entries(TEMPLATES).flatMap(([name, template]) =>
  MAIL_LOCALES.map((locale) => ({ name, template, locale })),
);

describe("the HTML part of every template in both languages", () => {
  it.each(CELLS.map((cell) => [`${cell.name} in ${cell.locale}`, cell] as const))(
    "%s is built with a slot for each paragraph, a link button only where it has a link, and its language",
    (_title, { name, template, locale }) => {
      const vars = SAMPLES.find((sample) => template.vars.safeParse(sample).success);
      expect(vars, `no sample fits ${name}`).toBeDefined();
      const link = template.sealedLink ? LINK : "";
      const { subject, text } = template.render(locale, link, vars);
      const paragraphs = paragraphsOf(text).filter((paragraph) => paragraph !== link);
      expect(MAIL_HTML[name]?.[locale]?.slots, name).toBe(paragraphs.length);
      const html = mailHtml(name, locale, subject, text, link);
      expect(html).toContain(`lang="${locale}"`);
      expect(html).toContain(`dir="${DIRECTIONS[locale]}"`);
      expect(html).not.toContain("{{");
      expect(html?.includes(`href="${LINK.replace("&", "&amp;")}"`), name).toBe(template.sealedLink);
      for (const paragraph of paragraphs) {
        const plain = paragraph.replaceAll(FSI, "").replaceAll(PDI, "").replaceAll("\n", "<br>");
        const shown = html?.replaceAll("<bdi>", "").replaceAll("</bdi>", "").replaceAll("&#39;", "'");
        expect(shown, name).toContain(plain.replaceAll("&", "&amp;"));
      }
    },
  );
});

describe("filling a mail", () => {
  it("escapes what comes from the text and the subject, so no value adds markup or fills a placeholder", () => {
    const html = mailHtml(
      "verify_email",
      "en",
      "<b>x</b>",
      `Hello <script>alert(1)</script> "quoted" & {{subject}}\n\n${LINK}`,
      LINK,
    );
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<b>x</b>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("{{subject}}");
  });

  it("puts a name isolated for mixed direction in a bdi and joins paragraphs beyond the slots into the last", () => {
    const html = mailHtml("account_security", "ar", "s", `${FSI}Shop Page${PDI}\n\none\n\ntwo\n\nthree`, "");
    expect(html).toContain("<bdi>Shop Page</bdi>");
    expect(html).toContain("two<br><br>three");
  });

  it("has no HTML for a template that was not built", () => {
    expect(mailHtml("not_a_template", "en", "s", "text", "")).toBeUndefined();
  });
});
