import { describe, expect, it } from "vitest";
import type { Doc, VariantDoc } from "../composer-data";
import { insertAt } from "./insert";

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
