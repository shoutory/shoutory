import { describe, expect, it } from "vitest";
import { jsonText, printable } from "./output.js";

const ESC = String.fromCodePoint(0x1b);
const BELL = String.fromCodePoint(0x07);
const NUL = String.fromCodePoint(0);
const CSI = String.fromCodePoint(0x9b);

describe("server text on a terminal", () => {
  it.each([
    ["a colour sequence", `a${ESC}[31mb`],
    ["a title sequence", `a${ESC}]0;title${BELL}b`],
    ["a carriage return", "a\rb"],
    ["a null", `a${NUL}b`],
    ["a one-byte control introducer", `a${CSI}2Jb`],
  ])("carries no control character after %s", (_name, text) => {
    const shown = printable(text);
    expect([...shown].filter((c) => /\p{Cc}/u.test(c) && c !== "\n")).toEqual([]);
    expect(shown).toMatch(/^a.*b$/);
  });

  // Direction marks and the two line breaks that are not control characters.
  it.each([0x200e, 0x200f, 0x061c, 0x2028, 0x2029])("carries no code point %i, in text or JSON", (point) => {
    const hidden = String.fromCodePoint(point);
    expect(printable(`a${hidden}b`)).toBe("ab");
    expect(jsonText(`a${hidden}b`)).not.toContain(hidden);
    expect(JSON.parse(jsonText(`a${hidden}b`))).toBe(`a${hidden}b`);
  });
});
