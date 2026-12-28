import { describe, expect, it } from "vitest";
import type { Doc, VariantDoc } from "../composer-data";
import { insertAt, utmLinkCount, withUtm } from "./insert";

const variant = (change: Partial<VariantDoc> = {}): VariantDoc => ({
  channelId: "c1",
  locale: null,
  postType: "text",
  override: null,
  threadParts: [],
  firstComment: "",
  mediaOverride: null,
  settings: {},
  ...change,
});
const docOf = (base: string, ...variants: VariantDoc[]): Doc => ({
  base,
  baseMedia: [],
  variants: variants.length > 0 ? variants : [variant()],
});

// [what, the document, the remembered field and range, the tab, the document after, the caret after]
const ROWS: [
  string,
  Doc,
  { field: string; start: number; end: number } | null,
  string,
  Partial<Doc>,
  number,
][] = [
  [
    "the base text at the caret",
    docOf("Hello world"),
    { field: "text:all", start: 5, end: 5 },
    "all",
    { base: "Hello[X] world" },
    8,
  ],
  [
    "the base text over a selection",
    docOf("Hello world"),
    { field: "text:all", start: 0, end: 5 },
    "all",
    { base: "[X] world" },
    3,
  ],
  ["the end of the base when no field was remembered", docOf("Hello"), null, "all", { base: "Hello[X]" }, 8],
  [
    "a caret past the end of the text",
    docOf("Hi"),
    { field: "text:all", start: 50, end: 50 },
    "all",
    { base: "Hi[X]" },
    5,
  ],
  [
    "the end of the text of the tab when none was remembered",
    docOf("Base", variant({ override: "Own" })),
    null,
    "c1",
    { variants: [variant({ override: "Own[X]" })] },
    6,
  ],
  [
    "the text of a channel, which becomes its own",
    docOf("Base"),
    { field: "text:c1", start: 0, end: 0 },
    "c1",
    { variants: [variant({ override: "[X]Base" })] },
    3,
  ],
  [
    "a thread part",
    docOf("Base", variant({ threadParts: ["one", "two"] })),
    { field: "parts.1:c1", start: 3, end: 3 },
    "c1",
    { variants: [variant({ threadParts: ["one", "two[X]"] })] },
    6,
  ],
  [
    "the first comment, the field after the last part",
    docOf("Base", variant({ threadParts: ["one"], firstComment: "note" })),
    { field: "parts.1:c1", start: 4, end: 4 },
    "c1",
    { variants: [variant({ threadParts: ["one"], firstComment: "note[X]" })] },
    7,
  ],
  [
    "a part past the first comment, which the document has no field for",
    docOf("Base", variant({ threadParts: ["one"] })),
    { field: "parts.5:c1", start: 0, end: 0 },
    "c1",
    { variants: [variant({ threadParts: ["one"], override: "Base[X]" })] },
    7,
  ],
];

describe("insertAt", () => {
  it.each(ROWS)("writes into %s", (_what, doc, cursor, tab, after, caret) => {
    const done = insertAt(doc, cursor, tab, "[X]");
    expect(done.doc).toEqual({ ...doc, ...after });
    expect(done.caret).toBe(caret);
  });
});

const UTM = { source: "news", medium: "email", campaign: "may" };
const TAGGED = "utm_source=news&utm_medium=email&utm_campaign=may";

describe("withUtm", () => {
  const ROWS_UTM: [string, Doc, string, Doc][] = [
    [
      "the base text on the first tab",
      docOf("See https://a.test/x now"),
      "all",
      docOf(`See https://a.test/x?${TAGGED} now`),
    ],
    [
      "a channel's own text",
      docOf("base", variant({ override: "Go https://a.test/" })),
      "c1",
      docOf("base", variant({ override: `Go https://a.test/?${TAGGED}` })),
    ],
    [
      "a thread part and the first comment of the channel",
      docOf("base", variant({ threadParts: ["https://a.test/p"], firstComment: "https://a.test/c" })),
      "c1",
      docOf(
        "base",
        variant({
          threadParts: [`https://a.test/p?${TAGGED}`],
          firstComment: `https://a.test/c?${TAGGED}`,
        }),
      ),
    ],
    [
      "a channel that follows the base text, which then becomes its own",
      docOf("Read https://a.test/", variant()),
      "c1",
      docOf("Read https://a.test/", variant({ override: `Read https://a.test/?${TAGGED}` })),
    ],
    ["a channel with no links keeps following the base", docOf("no links"), "c1", docOf("no links")],
  ];
  it.each(ROWS_UTM)("adds the preset to %s", (_what, doc, tab, after) => {
    expect(withUtm(doc, tab, UTM)).toEqual(after);
  });

  it("changes nothing for a tab with no channel", () => {
    const doc = docOf("https://a.test/");
    expect(withUtm(doc, "gone", UTM)).toBe(doc);
  });
});

describe("utmLinkCount", () => {
  const FULL = `https://a.test/y?${TAGGED}`;
  it.each([
    ["no link", docOf("no links"), "all", 0],
    ["two links on the base tab", docOf("https://a.test/1 https://a.test/2"), "all", 2],
    ["a link that already has every parameter", docOf(`see ${FULL}`), "all", 0],
    ["one of two links tagged already", docOf(`${FULL} https://a.test/x`), "all", 1],
    [
      "the text, a part and the comment of a channel",
      docOf(
        "base",
        variant({
          override: "https://a.test/t",
          threadParts: ["https://a.test/p"],
          firstComment: "https://a.test/c",
        }),
      ),
      "c1",
      3,
    ],
    ["a tab with no channel", docOf("https://a.test/"), "gone", 0],
  ])("counts %s", (_what, doc, tab, count) => {
    expect(utmLinkCount(doc, tab, UTM)).toBe(count);
  });
});

describe("insertAt beside words", () => {
  // What stands before the caret, what is inserted, what follows it, and the text that results.
  it.each([
    ["word", "{name}", "", "word {name}"],
    ["end.", "#news", "", "end. #news"],
    ["نعم،", "@x", "", "نعم، @x"],
    ["(", "news", "", "(news"],
    ['say "', "news", "", 'say "news'],
    ['"quoted"', "news", "", '"quoted" news'],
    ["#", "tag", "", "#tag"],
    ["a.test/", "path", "", "a.test/path"],
    ["utm_", "x", "", "utm_x"],
    ["line\n", "#news", "", "line\n#news"],
    ["", "#news", "word", "#news word"],
    ["ab", "{name}", "cd", "ab {name} cd"],
    ["Hi ", "{name}", ", welcome", "Hi {name}, welcome"],
    ["word", ".", "", "word."],
    ["word", "🎉", "", "word🎉"],
  ])("keeps %j apart from %j before %j", (before, text, after, result) => {
    const at = before.length;
    const done = insertAt(docOf(`${before}${after}`), { field: "text:all", start: at, end: at }, "all", text);
    expect(done.doc.base).toBe(result);
    expect(done.caret).toBe(result.length - after.length);
  });
});

describe("insertAt without a field to write into", () => {
  it("falls back to the text of the tab when the remembered channel is not there any more", () => {
    const done = insertAt(docOf("Hello"), { field: "text:gone", start: 0, end: 0 }, "all", "[X]");
    expect(done.doc.base).toBe("Hello[X]");
    expect(done.field).toBe("text:all");
  });

  it("answers the field the text went into, so focus can return to it", () => {
    expect(insertAt(docOf("a"), { field: "text:all", start: 0, end: 0 }, "all", "[X]").field).toBe(
      "text:all",
    );
    expect(
      insertAt(
        docOf("a", variant({ threadParts: ["p"] })),
        { field: "parts.0:c1", start: 0, end: 0 },
        "c1",
        "[X]",
      ).field,
    ).toBe("parts.0:c1");
  });
});
