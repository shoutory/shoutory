import { describe, expect, it } from "vitest";
import { countText } from "../counting/count-text.js";
import { applyDefaults, removeDefaults, type TextDefaults } from "./defaults.js";

const UTM = { source: "news letter", medium: "email", campaign: "launch" };
const ADDED = "utm_source=news%20letter&utm_medium=email&utm_campaign=launch";
const SIGNED: TextDefaults = { signature: "Acme" };
const TRACKED: TextDefaults = { utm: UTM };
const BOTH: TextDefaults = { signature: "More: https://acme.example.test", utm: UTM };
const link = (path: string) => `https://a.example.test/${path}`;

// The shared text, the channel's defaults and what the channel sends.
const LAYERS: [string, string, TextDefaults, string][] = [
  ["with no defaults", "Hello", {}, "Hello"],
  ["with a signature", "Hello", SIGNED, "Hello\n\nAcme"],
  ["with an empty signature", "Hello", { signature: "" }, "Hello"],
  ["with UTM only", `See ${link("p")}`, TRACKED, `See ${link("p")}?${ADDED}`],
  [
    "with both, the signature's link tracked too",
    `See ${link("p")}`,
    BOTH,
    `See ${link("p")}?${ADDED}\n\nMore: https://acme.example.test?${ADDED}`,
  ],
  [
    "with a link typed after the others",
    `One ${link("a")} then ${link("b?x=1")}`,
    TRACKED,
    `One ${link("a")}?${ADDED} then ${link("b?x=1")}&${ADDED}`,
  ],
  ["that ends like the signature", "We are Acme", SIGNED, "We are Acme\n\nAcme"],
  ["that ends in a line break", "Hello\n", SIGNED, "Hello\n\n\nAcme"],
  ["that is empty", "", BOTH, ""],
  ["written right to left", "مرحبا بكم", { signature: "فريق أكمي" }, "مرحبا بكم\n\nفريق أكمي"],
];

describe("a channel's defaults over the shared text", () => {
  it.each(LAYERS)("sends a text %s, and finds the shared text again", (_what, shared, defaults, sent) => {
    expect(applyDefaults(shared, defaults)).toBe(sent);
    expect(removeDefaults(sent, defaults)).toBe(shared);
  });

  // Texts that applying the defaults to anything would not give: each is the channel's own.
  it.each([
    ["has no signature", "Hello", SIGNED],
    ["ends like the signature without its blank line", "We are Acme", SIGNED],
    ["is the signature alone", "Acme", SIGNED],
    ["has the signature before the end", "Hello\n\nAcme\n\nPS", SIGNED],
    ["has a link without the parameters", `See ${link("p")}`, TRACKED],
    ["has a link with only some of them", `${link("p")}?utm_medium=email`, TRACKED],
  ])("leaves alone a text that %s", (_what, sent, defaults) => {
    expect(removeDefaults(sent, defaults)).toBeNull();
  });

  it("keeps a parameter the writer set, and one that is not the preset's", () => {
    const shared = `${link("p")}?utm_source=mine`;
    const sent = `${shared}&utm_medium=email&utm_campaign=launch`;
    expect(applyDefaults(shared, TRACKED)).toBe(sent);
    expect(removeDefaults(sent, TRACKED)).toBe(shared);
  });

  it("counts the signature and the parameters in the limit", () => {
    const rule = { unit: "graphemes" } as const;
    const sent = applyDefaults(link("p"), { signature: "Acme", utm: UTM });
    expect(countText(rule, sent)).toBe(`${link("p")}?${ADDED}\n\nAcme`.length);
  });
});
