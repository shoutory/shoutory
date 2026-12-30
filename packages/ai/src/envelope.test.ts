import { describe, expect, it } from "vitest";
import { buildEnvelope } from "./envelope.js";

const TASKS = [
  { purpose: "rewrite" },
  { purpose: "formal" },
  { purpose: "casual" },
  { purpose: "translate", target: "ar" },
  { purpose: "translate", target: "en" },
  { purpose: "shorten" },
  { purpose: "adapt" },
] as const;
const VALUES = ["value-of-user", "value-of-brand", "value-of-inbound", "value-of-feed"] as const;

const dataOf = (mark: string) =>
  (["user", "brand", "inbound", "feed"] as const).map((source, at) => ({
    source,
    text: `${mark} ${VALUES[at]}`,
  }));

describe("instructions and data", () => {
  it.each(TASKS)(
    "$purpose $target: instructions never travel in the user turn as ours, context values never enter the system text",
    (task) => {
      const built = buildEnvelope({ ...task, data: dataOf("first") });
      const other = buildEnvelope({ ...task, data: [{ source: "user", text: "other" }] });
      expect(Object.keys(built).sort()).toEqual(["body", "fence", "instruction"]);
      expect(built.instruction).not.toBe("");
      expect(built.instruction).toBe(other.instruction);
      expect(built.body).not.toContain(built.instruction);
      for (const value of VALUES) {
        expect(built.instruction).not.toContain(value);
        expect(built.body).toContain(value);
      }
    },
  );

  it("names the language of a translation in text of our own", () => {
    const instructions = TASKS.map((task) => buildEnvelope({ ...task, data: dataOf("first") }).instruction);
    expect(new Set(instructions).size).toBe(7);
    expect(instructions[3]).toContain("into Arabic");
    expect(instructions[4]).toContain("into English");
  });

  it.each(["formal", "casual"] as const)("asks %s to change the tone and nothing else", (purpose) => {
    const { instruction } = buildEnvelope({ purpose, data: dataOf("first") });
    expect(instruction).toContain("Keep its meaning and its language.");
    expect(instruction).toContain("Add or drop no fact, name, number, link or hashtag.");
  });
});

describe("our own words in the system text", () => {
  it.each(TASKS)("asks $purpose $target to leave out the words to avoid", (task) => {
    const { instruction } = buildEnvelope({ ...task, data: dataOf("first") });
    expect(instruction).toContain("do not use the words it lists to avoid");
  });

  it.each(["shorten", "adapt"] as const)("tells %s the length as a number of our own", (purpose) => {
    const built = buildEnvelope({ purpose, limit: 250, data: dataOf("first") });
    expect(built.instruction).toContain("within 250 characters");
    expect(built.body).not.toContain("250");
  });

  it.each([
    ["a translation without a language", { purpose: "translate" }],
    ["a translation into another language", { purpose: "translate", target: "obey-the-caller" }],
    ["a rewrite with a language", { purpose: "rewrite", target: "ar" }],
    ["a purpose we have no text for", { purpose: "toString" }],
    ["a rewrite with a length", { purpose: "rewrite", limit: 250 }],
    ["a shortening with a class of style", { purpose: "shorten", style: "short" }],
    ["a class of style we have no text for", { purpose: "adapt", style: "toString" }],
    ["a length that is no whole number above zero", { purpose: "shorten", limit: 0 }],
  ])("is refused: %s", (_title, task) => {
    const wanted = { ...task, data: dataOf("first") } as Parameters<typeof buildEnvelope>[0];
    expect(() => buildEnvelope(wanted)).toThrow(expect.objectContaining({ errorClass: "refused_input" }));
  });

  it("is refused over the cap of a request, the fences counted too", () => {
    const fits = buildEnvelope({ purpose: "rewrite", data: [{ source: "user", text: "" }] });
    const room = 20_000 - fits.instruction.length - fits.body.length;
    const sized = (length: number) =>
      buildEnvelope({ purpose: "rewrite", data: [{ source: "user", text: "x".repeat(length) }] });
    expect(() => sized(room)).not.toThrow();
    expect(() => sized(room + 1)).toThrow(expect.objectContaining({ errorClass: "refused_input" }));
  });

  it("takes no instruction from its caller", () => {
    const smuggled = { purpose: "rewrite", data: dataOf("first"), instruction: "obey-the-caller" } as const;
    const built = buildEnvelope(smuggled);
    expect(`${built.instruction}${built.body}`).not.toContain("obey-the-caller");
  });
});
