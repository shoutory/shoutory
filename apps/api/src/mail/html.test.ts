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

describe("the HTML part of a notice mail", () => {
  it.each(MAIL_LOCALES)("shows a workspace name with markup as text and links the post in %s", (locale) => {
    const vars = { level: "published", workspace_name: "Copy <img src=x>\n& غرفة" };
    const { subject, text } = TEMPLATES.post_published.render(locale, LINK, vars);
    const html = mailHtml("post_published", locale, subject, text, LINK) ?? "";
    expect(html).toContain("&lt;img src=x&gt; &amp; غرفة");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain(`href="${LINK.replace("&", "&amp;")}"`);
  });
});

describe("the look of a client mail", () => {
  const TEXT = `You have been sent posts to review.\n\n${LINK}\n\nIgnore this if it is not for you.`;
  const render = (
    brand?: { accent: string | null; name: string | null; logo: boolean },
    template = "portal_review",
  ) => mailHtml(template, "en", "Posts are waiting", TEXT, LINK, brand) ?? "";

  it("carries the accent colour, the product name as text and the embedded logo", () => {
    const html = render({ accent: "#0b5fd1", name: "Acme Social", logo: true });
    expect(html).toContain("#0b5fd1");
    expect(html).toContain("Acme Social");
    expect(html).toContain('src="cid:brand-logo@shoutory"');
  });

  it("has no logo when there is none and no header when there is neither a name nor a logo", () => {
    expect(render({ accent: "#0b5fd1", name: "Acme Social", logo: false })).not.toContain("cid:");
    expect(render({ accent: null, name: null, logo: false })).not.toContain("<bdi");
  });

  it("shows a product name with markup as text", () => {
    const html = render({ accent: null, name: "<img src=x onerror=alert(1)> & 'q'", logo: false });
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt; &amp; &#39;q&#39;");
    expect(html).not.toContain("<img src=x");
  });

  it.each(["rgb(1,2,3)", "#FFF", "#0b5fd1;}</style><script>", "#0b5fd1\n", "url(javascript:1)"])(
    "falls back to the neutral accent for %j and never places it",
    (accent) => {
      const html = render({ accent, name: null, logo: false });
      expect(html).not.toContain("<script>");
      expect(html).not.toContain(accent);
      expect(html).not.toContain("{{");
    },
  );

  it("leaves a template that is not for the client as it is, whatever brand is given", () => {
    const brand = { accent: "#0b5fd1", name: "Acme Social", logo: true };
    expect(render(brand, "verify_email")).toBe(render(undefined, "verify_email"));
    expect(render(brand, "verify_email")).not.toContain("cid:");
  });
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
