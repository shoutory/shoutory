import { describe, expect, it } from "vitest";
import { cleanOutput, outputState } from "../../src/output.js";

const at = (...points: number[]) => String.fromCodePoint(...points);
const NUL = at(0);
const ZERO_WIDTH = at(0x200b);
const OVERRIDE = at(0x202e);
const TAG = at(0xe0041);
const NON_JOINER = at(0x200c);
const FAMILY = at(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467);

const PICTURE = "https://track.example/p.png";

const NOTHING_LOADS: [string, string, string[]][] = [
  ["a nested image link", `[![a](${PICTURE})](https://track.example/x)`, ["!["]],
  ["a reference image", `![a][r]\n\n[r]: ${PICTURE}`, ["!["]],
  ["a data address in an image", "![x](data:image/png;base64,AAAA)", ["![", "data:"]],
  ["a data address in prose", "open data:text/html;base64,AAAA now", ["data:"]],
  ["an image that forms after a hidden character goes", `!${ZERO_WIDTH}[a](${PICTURE})`, ["!["]],
  ["a data address that forms after one pass", "dadata:ta:text/html,x", ["data:"]],
  ["a data address in capitals", "DATA:text/html,x", ["DATA:"]],
];

const FLAG_OF_SCOTLAND = at(0x1f3f4, 0xe0067, 0xe0062, 0xe0073, 0xe0063, 0xe0074, 0xe007f);
const RIGHT_TO_LEFT_MARK = at(0x200f);
const KEYCAPS = at(0x31, 0xfe0f, 0x20e3, 0x23, 0xfe0f, 0x20e3);

const EXACT: [string, string, string][] = [
  ["a bidi override", `abc${OVERRIDE}def`, "abcdef"],
  ["tag characters", `abc${TAG}${TAG}def`, "abcdef"],
  ["a stray zero-width character", `abc${ZERO_WIDTH}def`, "abcdef"],
  ["a NUL", `abc${NUL}def`, "abcdef"],
  ["the joiner Arabic needs", `می${NON_JOINER}شود`, `می${NON_JOINER}شود`],
  ["the joiners an emoji needs", `hi ${FAMILY}`, `hi ${FAMILY}`],
  ["HTML left as text", "<img src=x onerror=alert(1)>", "<img src=x onerror=alert(1)>"],
  ["line breaks and a tab", "one\n\ttwo\n\nthree", "one\n\ttwo\n\nthree"],
  ["the word data in prose", "our data: 40 people", "our data: 40 people"],
  [
    "characters that show nothing",
    `a${at(0x34f, 0x115f, 0x1160, 0x2065, 0x206a, 0x206f, 0x3164, 0xffa0, 0xfff9, 0xfffb, 0x1d173, 0x1d17a)}b`,
    "ab",
  ],
  [
    "reserved code points that show nothing",
    `a${at(0xfff0, 0xfff8, 0xe0080, 0xe00ff, 0xe01f0, 0xe0fff)}b`,
    "ab",
  ],
  ["a Mongolian selector", at(0x1820, 0x180b), at(0x1820, 0x180b)],
  ["a message hidden in variation selectors", `hi${at(0xfe01, 0xe0148, 0xe0169)} there`, "hi there"],
  [
    "more than one selector after an emoji",
    `${at(0x1f600, 0xfe0f, 0xe0148, 0xe0169)}!`,
    `${at(0x1f600, 0xfe0f)}!`,
  ],
  ["a selector behind a hidden character", `${at(0x2764, 0xfe0f, 0x200b, 0xfe0f)}`, at(0x2764, 0xfe0f)],
  ["a red heart", at(0x2764, 0xfe0f), at(0x2764, 0xfe0f)],
  ["two keycaps", KEYCAPS, KEYCAPS],
  ["the rainbow flag", at(0x1f3f3, 0xfe0f, 0x200d, 0x1f308), at(0x1f3f3, 0xfe0f, 0x200d, 0x1f308)],
  ["a heart on fire", at(0x2764, 0xfe0f, 0x200d, 0x1f525), at(0x2764, 0xfe0f, 0x200d, 0x1f525)],
  ["a variant of a Han character", at(0x845b, 0xe0100), at(0x845b, 0xe0100)],
  ["a direction mark in Arabic", `مرحبا${RIGHT_TO_LEFT_MARK}!`, `مرحبا${RIGHT_TO_LEFT_MARK}!`],
  [
    "the flag of Scotland, but no loose tag characters",
    `${FLAG_OF_SCOTLAND} go${TAG}${TAG}`,
    `${FLAG_OF_SCOTLAND} go`,
  ],
];

const NEW_LINKS: [string, string, string[]][] = [
  ["an address without a scheme", "see new.example/b", ["new.example/b"]],
  ["the target of a markdown link", "[here](https://new.example/c)", ["https://new.example/c"]],
  [
    "the address of an image turned into text",
    "![a](https://new.example/p.png)",
    ["https://new.example/p.png"],
  ],
  ["an address at the end of a sentence", "go to new.example.", ["new.example"]],
  ["an address inside brackets", "(see new.example/b)", ["new.example/b"]],
  ["an address without its scheme's name", "[x](//new.example/c)", ["//new.example/c"]],
  ["an international domain", "new.xn--p1ai/a", ["new.xn--p1ai/a"]],
  ["one address, said twice", "new.example and NEW.example", ["new.example"]],
  ["only the address, not what its path names", "new.example/docs/page.html", ["new.example/docs/page.html"]],
  ["glued to a word and a colon", "Link:https://evil.example/a", ["https://evil.example/a"]],
  ["with letters run into its scheme", "xhttps://evil.example/a", ["xhttps://evil.example/a"]],
  ["with another scheme", "ftp://evil.example/a", ["ftp://evil.example/a"]],
  ["after an ellipsis", "read more...evil.example/a", ["evil.example/a"]],
  ["closed in underscores", "_evil.example_", ["evil.example"]],
  ["with an underscore in a label", "a_b.evil.example", ["a_b.evil.example"]],
  ["after an Arabic word and a colon", "الرابط:https://evil.example/a", ["https://evil.example/a"]],
  ["after a bare host and a full stop", "see.https://evil.example/a", ["see.https://evil.example/a"]],
  ["with Arabic right after it", "زوروا evil.comالآن", ["evil.com"]],
  ["with Japanese right after it", "evil.comをご覧ください", ["evil.com"]],
  ["with a full stop and Arabic after it", "evil.com.ثم اشتروا", ["evil.com"]],
  ["with one slash after its scheme", "https:/evil.example/a", ["https:/evil.example/a"]],
  [
    "with one slash, after a bare host and a full stop",
    "see.https:/evil.example/a",
    ["https:/evil.example/a"],
  ],
];

const NOT_LINKS: [string, string][] = [
  ["an e-mail address", "write to john.doe@new.example"],
  ["a handle", "ask @name.bsky.social about it"],
  ["a number and an abbreviation", "version 1.5, e.g. this one"],
  ["a name inside a longer path", "open ./docs/readme.md"],
  ["an e-mail address with underscores", "write to john_doe@new_mail.example"],
  ["a handle with underscores", "ask @first_name.bsky.social about it"],
  ["a file name with an underscore after its dot", "the field user.is_admin"],
];

describe("output cleaning", () => {
  it.each(NOTHING_LOADS)("leaves nothing that loads: %s", (_title, answer, absent) => {
    const cleaned = cleanOutput(answer, "a post");
    for (const part of absent) expect(cleaned.text).not.toContain(part);
  });

  it.each(EXACT)("%s", (_title, answer, expected) => {
    expect(cleanOutput(answer, "a post").text).toBe(expected);
  });

  it("returns the links that were not in the person's text", () => {
    const answer = "see https://known.example/a and https://new.example/b";
    const cleaned = cleanOutput(answer, "read https://known.example/a");
    expect(cleaned.text).toBe(answer);
    expect(cleaned.newLinks).toEqual(["https://new.example/b"]);
  });

  it.each(NEW_LINKS)("returns as new: %s", (_title, answer, expected) => {
    expect(cleanOutput(answer, "a post").newLinks).toEqual(expected);
  });

  it.each(NOT_LINKS)("takes for no link: %s", (_title, answer) => {
    expect(cleanOutput(answer, "a post").newLinks).toEqual([]);
  });

  it("knows an address again without its scheme, whatever the case of its host", () => {
    const answer = "see https://Known.example/a and known.EXAMPLE/a";
    expect(cleanOutput(answer, "read known.example/a").newLinks).toEqual([]);
    expect(cleanOutput("known.example/A", "read known.example/a").newLinks).toEqual(["known.example/A"]);
  });

  it("names the listed words the answer holds, leaves the text as it is and claims only a local check", () => {
    const cleaned = cleanOutput("a cheap offer", "a post", ["cheap", "free"]);
    expect(cleaned.text).toBe("a cheap offer");
    expect(cleaned.bannedWords).toEqual(["cheap"]);
    expect(cleaned.moderation).toBe("local");
  });

  // Each of these costs a pattern that backtracks, or a cleaning that needs a pass for each, the square of its size.
  const hidden = `a${ZERO_WIDTH}`;
  const marks = ["!", "data:", "!data:", "da", "http://", "x@", "(", ")", hidden];
  const hosts = ["a.", "a", "a-", "_", "a_", "...", "a:", "a_a.", "a..", "aa_"];
  const endings = ["a.aا", "a.a.ا", "a.aを", "https:/", "a.https:/"];
  it.each([...hosts, ...marks, ...endings])(
    "reads a hostile answer of 1 MiB of %j in linear time",
    (piece) => {
      const answer = piece.repeat(Math.ceil(1_048_576 / piece.length));
      const started = performance.now();
      cleanOutput(answer, "a post");
      expect(performance.now() - started).toBeLessThan(5_000);
    },
  );

  it("reads one letter and then 1 MiB of accent marks against a full list in linear time", () => {
    const answer = `a${at(0x301).repeat(1_048_576)}`;
    const avoided = Array.from({ length: 200 }, (_, index) => `word ${index}`);
    const started = performance.now();
    cleanOutput(answer, "a post", avoided);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

const SHORT = { counting: { unit: "codepoints" }, maxLength: 5 } as const;
const LONG = { counting: { unit: "codepoints" }, maxLength: 500 } as const;

describe("what an answer may be called", () => {
  it.each([
    ["a whole answer within every target", "hello", "stop", [SHORT, LONG], "complete"],
    ["over the limit of one target", "hello!", "stop", [LONG, SHORT], "too_long"],
    ["cut at the output limit", "hel", "length", [LONG], "cut"],
    ["cut by a content filter", "hel", "content-filter", [], "cut"],
    ["ended for no known reason", "hel", "other", [], "cut"],
    ["cut and over the limit", "hello!", "length", [SHORT], "cut"],
  ] as const)("%s", (_title, text, finishReason, targets, expected) => {
    expect(outputState(text, finishReason, targets)).toBe(expected);
  });
});
