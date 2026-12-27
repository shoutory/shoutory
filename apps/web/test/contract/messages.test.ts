import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const src = join(import.meta.dirname, "../../src");
const PLURAL_FORMS = ["zero", "one", "two", "few", "many", "other"];

// The ids a source file uses: `<Trans id="a.b">` and `t({ id: "a.b", ... })`; an HTML id has no dot and is ignored.
function usedIds(text: string) {
  const found = text.matchAll(/(?:<Trans\b[^>]*?\bid=|\bid:\s*)["']([\w-]+(?:\.[\w-]+)+)["']/g);
  return [...found].map((match) => match[1] ?? "");
}

// A message written without an explicit id (`<Trans>text</Trans>`, t`text`, t("text"), t({ message })) would get a
// generated id that no scan can find, so each of these shapes is itself a finding.
const WITHOUT_ID = [
  /<(?:Trans|Plural)\b(?![^>]*\bid=)/,
  /\b(?:t|msg)`/,
  /\b(?:t|msg)\(\s*["'`]/,
  /\b(?:t|msg)\(\{(?![^}]*\bid:)/,
];
// A call whose object the formatter breaks open (`t({` at the end of a line) carries its id on the next line.
const withoutId = (text: string) =>
  text.split("\n").filter((line, index, lines) => {
    const call = /\(\{\s*$/.test(line) ? `${line}${lines[index + 1] ?? ""}` : line;
    return WITHOUT_ID.some((re) => re.test(call));
  });

// The messages of a PO catalog, by id; the header entry (empty id) is not a message. A long message continues on
// further quoted lines, which are joined.
function catalog(po: string) {
  const entries = po.matchAll(/^msgid "([^"]+)"\nmsgstr ((?:"(?:[^"\\]|\\.)*"(?:\n|$))+)/gm);
  return new Map(
    [...entries].map(([, id, body]) => [
      id ?? "",
      [...(body ?? "").matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((part) => part[1]).join(""),
    ]),
  );
}

const missingIn = (ids: Iterable<string>, messages: Map<string, string>) =>
  [...ids].filter((id) => !messages.has(id));

// An example shown in an empty field (an id with a ph segment) is often the same value in every language.
const untranslated = (source: Map<string, string>, target: Map<string, string>) =>
  [...target]
    .filter(([id, text]) => text === "" || (text === source.get(id) && !id.split(".").includes("ph")))
    .map(([id]) => id);

// A plural message lists its forms as `zero {..} one {..}`; Arabic needs all six.
function lackingPluralForms(messages: Map<string, string>) {
  return [...messages].flatMap(([id, text]) => {
    if (!/\{\w+,\s*plural,/.test(text)) return [];
    const absent = PLURAL_FORMS.filter((form) => !new RegExp(`\\b${form}\\s*\\{`).test(text));
    return absent.length > 0 ? [`${id}: ${absent.join(", ")}`] : [];
  });
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

const read = (locale: string) => catalog(readFileSync(join(src, `messages/${locale}.po`), "utf8"));
const en = read("en");
const ar = read("ar");

describe("message catalogs", () => {
  it("every message id used exists in en and ar catalogs", () => {
    const ids = new Set(sourceFiles(src).flatMap((file) => usedIds(readFileSync(file, "utf8"))));
    expect(ids.size >= 1).toBe(true);
    expect({ en: missingIn(ids, en), ar: missingIn(ids, ar) }).toEqual({ en: [], ar: [] });
  });
});

describe("explicit message ids", () => {
  it("every message in the sources carries an explicit id", () => {
    const lines = sourceFiles(src).flatMap((file) => withoutId(readFileSync(file, "utf8")));
    expect(lines).toEqual([]);
  });

  it.each([
    ["a Trans element", "<Trans>Hello</Trans>"],
    ["a Plural element", '<Plural value={n} one="a" other="b" />'],
    ["a t template", "const s = t`Hello`;"],
    ["a t call with a string", 'const s = t("Hello");'],
    ["a msg call without an id", 'const m = msg({ message: "Hello" });'],
    ["a broken-open t call without an id", 't({\n  message: plural(n, { one: "a", other: "b" }),\n})'],
  ])("the id scan finds %s", (_name, text) => {
    expect(withoutId(text)).toHaveLength(1);
  });

  it.each([
    ["a Trans element with an id", '<Trans id="a.b">Hello</Trans>'],
    ["a t call with an id", 't({ id: "a.b", message: "Hello" })'],
    [
      "a broken-open t call with its id on the next line",
      't({\n  id: "a.b",\n  message: plural(n, { one: "a" }),\n})',
    ],
  ])("the id scan accepts %s", (_name, text) => {
    expect(withoutId(text)).toEqual([]);
  });
});

describe("unused messages", () => {
  it("no catalog holds an id that no source names", () => {
    const sources = sourceFiles(src)
      .map((file) => readFileSync(file, "utf8"))
      .join("\n");
    expect([...en.keys()].filter((id) => !/["'`]/.test(id) && !sources.includes(`"${id}"`))).toEqual([]);
  });
});

describe("catalog contents", () => {
  it("en and ar hold the same ids", () => {
    expect({ notInAr: missingIn(en.keys(), ar), notInEn: missingIn(ar.keys(), en) }).toEqual({
      notInAr: [],
      notInEn: [],
    });
  });

  it("the scan reports an id that a catalog lacks", () => {
    const used = usedIds(
      '<Trans id="a.present" /> {t({ id: "a.missing", message: "x" })} <main id="main" />',
    );
    expect(used).toEqual(["a.present", "a.missing"]);
    expect(missingIn(used, catalog('msgid "a.present"\nmsgstr "x"'))).toEqual(["a.missing"]);
  });

  it("every ar message is written and differs from its en text", () => {
    expect(untranslated(en, ar)).toEqual([]);
  });

  it.each([
    ["an empty message", 'msgid "a.b"\nmsgstr ""', ["a.b"]],
    ["a message copied from en", 'msgid "a.b"\nmsgstr "Save"', ["a.b"]],
    ["a translated message", 'msgid "a.b"\nmsgstr "حفظ"', []],
    ["an example value copied from en", 'msgid "a.ph.b"\nmsgstr "Save"', []],
    ["an empty example", 'msgid "a.ph.b"\nmsgstr ""', ["a.ph.b"]],
  ])("the translation check on %s", (_name, po, expected) => {
    const source = catalog('msgid "a.b"\nmsgstr "Save"\n\nmsgid "a.ph.b"\nmsgstr "Save"');
    expect(untranslated(source, catalog(po))).toEqual(expected);
  });

  it("every plural message in the ar catalog carries zero, one, two, few, many and other", () => {
    expect(lackingPluralForms(ar)).toEqual([]);
  });

  it.each([
    [
      "a catalog that lacks few",
      'msgstr "{n, plural, zero {a} one {b} two {c} many {d} other {e}}"',
      ["items: few"],
    ],
    ["a complete catalog", 'msgstr "{n, plural, zero {a} one {b} two {c} few {d} many {e} other {f}}"', []],
    [
      "a message on several lines that lacks few",
      'msgstr ""\n"{n, plural, zero {a} one {b} "\n"two {c} many {d} other {e}}"',
      ["items: few"],
    ],
    [
      "a message on several lines with every form",
      'msgstr ""\n"{n, plural, zero {a} one {b} two {c} "\n"few {d} many {e} other {f}}"',
      [],
    ],
  ])("the plural check on %s", (_name, msgstr, expected) => {
    expect(lackingPluralForms(catalog(`msgid "items"\n${msgstr}`))).toEqual(expected);
  });
});

// Words the Arabic copy does not use, in any text a person reads.
const REFUSED = [
  [
    "a passive built on tamma",
    /(?<![\p{L}\p{M}])[وفل]?(تم|تمّ|تمت|تمّت|يتم|يتمّ|تتم|تتمّ|سيتم|ستتم)(?![\p{L}\p{M}])/u,
  ],
  ["a second word for organization", /منظم[ةت]/u],
  ["a space where a line may part a preposition from its word", /ـ /u],
  ["a tanwin written after its alif", /\u0627\u064B/u],
] as const;

const refused = (texts: Iterable<readonly [string, string]>) =>
  [...texts].flatMap(([where, text]) =>
    REFUSED.filter(([, form]) => form.test(text)).map(([why]) => `${where}: ${why}`),
  );

// The Arabic texts that live outside the web catalog, read line by line. The API's are taken from the tree, so a new
// file is read without being named here.
const sourceText = (file: string) => readFileSync(join(src, "../../..", file), "utf8");
const API = "apps/api/src";
const API_ARABIC = readdirSync(join(src, "../../..", API), { recursive: true, encoding: "utf8" })
  .map((name) => `${API}/${name.replaceAll("\\", "/")}`)
  .filter((file) => /(?<!\.test)\.tsx?$/.test(file) && /[\u0621-\u064A]/.test(sourceText(file)));
const ARABIC_SOURCES = [
  "packages/core/src/reasons/ar.ts",
  "packages/providers/discord/src/manifest.ts",
  "packages/providers/telegram/src/manifest.ts",
  ...API_ARABIC,
];
const sourceLines = (file: string) =>
  sourceText(file)
    .split("\n")
    .map((line, at) => [`${file}:${at + 1}`, line] as const);

describe("Arabic wording", () => {
  it("reads the API files that hold Arabic", () => {
    expect(API_ARABIC).toEqual(
      expect.arrayContaining([
        "apps/api/src/mail/templates.ts",
        "apps/api/src/auth/oauth-provider/wait-page.ts",
      ]),
    );
  });

  it("no Arabic text, in the catalog or beside it, holds a refused form", () => {
    expect([...refused(ar), ...refused(ARABIC_SOURCES.flatMap(sourceLines))]).toEqual([]);
  });

  it.each([
    ["tamma before a noun", "تم الحفظ", 1],
    ["tamma joined to and", "وتمت الجدولة", 1],
    ["the future of it", "سيتم حذفه", 1],
    ["the other word for organization", "إعدادات المنظمة", 1],
    ["it with a pronoun", "منظمتك", 1],
    ["a preposition parted by a space", "ارتباط بـ Shoutory", 1],
    ["a preposition held to its word", "ارتباط بـ\\xa0Shoutory", 0],
    ["words that only share letters", "ثم اكتمل المتمم المنظم", 0],
    ["a tanwin after the alif", "شكر\u0627\u064B", 1],
    ["a tanwin before the alif", "شكر\u064B\u0627", 0],
  ])("the wording check on %s", (_name, text, found) => {
    expect(refused([["text", text]])).toHaveLength(found);
  });
});

describe("mixed-direction copy", () => {
  it("no ar message ends in a Latin token that ends in neutral marks, such as https://, without isolating it", () => {
    const loose = [...ar].filter(([, text]) => /[A-Za-z][:/]+$/.test(text)).map(([id]) => id);
    expect(loose).toEqual([]);
  });
});
