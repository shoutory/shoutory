import { describe, expect, it } from "vitest";
import {
  countersOf,
  type Doc,
  hashtagWarningsOf,
  issuesOf,
  type Provider,
  substitute,
  type VariantDoc,
} from "./composer-data";

const provider = (change: Partial<Provider> = {}): Provider => ({
  id: "net",
  display_name: "Net",
  lifecycle: "ga",
  capabilities: ["text"],
  counting: { unit: "graphemes" },
  limits: { text_length: 30 },
  follow_up_roles: ["thread_reply", "first_comment"],
  mention_syntax: null,
  ...change,
});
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
const only = (made: Provider) => () => made;

describe("the counters of a mention", () => {
  it.each([
    ["the provider's own form", provider({ mention_syntax: "<{handle}>" }), "<alice>".length],
    ["the plain handle where there is no syntax", provider({ mention_syntax: null }), "@alice".length],
    [
      "a remote handle by the counting rule of the provider",
      provider({ mention_syntax: "@{handle}", counting: { unit: "graphemes", mentions: "local_part" } }),
      "@alice".length,
    ],
  ])("counts %s", (_case, made, expected) => {
    const text =
      made.counting.mentions === "local_part" ? "{{mention:alice@example.social}}" : "{{mention:alice}}";
    expect(countersOf(made, text)[0]?.used).toBe(expected);
  });

  it("counts a token as it is written, so a long handle is over where the token alone would fit", () => {
    const made = provider({ limits: { text_length: 10 } });
    expect(countersOf(made, "{{mention:abcdefghijkl}}")[0]).toMatchObject({ used: 13, limit: 10 });
  });
});

describe("the text a variable is written into", () => {
  const VALUES = { name: "Sara", shop: "The Shop" };
  it("replaces a defined name in the base, an override, a thread part and the first comment", () => {
    const doc = docOf(
      "Hi {{name}}",
      variant({ override: "Dear {{ name }}", threadParts: ["At {{shop}}"], firstComment: "{{name}}!" }),
    );
    const shown = substitute(doc, VALUES);
    expect([
      shown.base,
      shown.variants[0]?.override,
      shown.variants[0]?.threadParts,
      shown.variants[0]?.firstComment,
    ]).toEqual(["Hi Sara", "Dear Sara", ["At The Shop"], "Sara!"]);
  });

  it("leaves a name with no value and changes nothing in a document with no token", () => {
    const doc = docOf("Hi {{nobody}}");
    expect(substitute(doc, VALUES)).toEqual(doc);
  });
});

describe("what blocks scheduling because of a variable", () => {
  it("names each variable still left in the text and in a part, once, as the server does", () => {
    const doc = docOf("Hi {{name}}", variant({ threadParts: ["Bye {{shop}} {{name}} {{shop}}"] }));
    const issues = issuesOf(substitute(doc, {}), only(provider({ limits: { text_length: 500 } })));
    expect(issues.filter((issue) => issue.reason === "variable_unresolved")).toEqual([
      { channelId: "c1", key: "text", reason: "variable_unresolved", names: ["name"] },
      { channelId: "c1", key: "parts.0", reason: "variable_unresolved", names: ["shop", "name"] },
    ]);
  });

  it("is clear once the values are written in, and counts the values: a long value is over the limit", () => {
    const doc = docOf("Hi {{name}}");
    const long = { name: "x".repeat(40) };
    expect(issuesOf(substitute(doc, { name: "Sara" }), only(provider()))).toEqual([]);
    expect(issuesOf(substitute(doc, long), only(provider()))).toEqual([
      { channelId: "c1", key: "text", reason: "too_long", over: 13 },
    ]);
  });
});

describe("the hashtag cap of a channel", () => {
  const capped = provider({ limits: { text_length: 500, hashtag_max_count: 2 } });
  it("names the channel, the count and the cap when the text holds more, and never blocks", () => {
    const doc = docOf("#a #b #c");
    expect(hashtagWarningsOf(doc, only(capped))).toEqual([{ channelId: "c1", count: 3, cap: 2 }]);
    expect(issuesOf(doc, only(capped))).toEqual([]);
  });

  it.each([
    ["at the cap", "#a #b"],
    ["under the cap", "#a"],
  ])("is quiet %s", (_case, text) => {
    expect(hashtagWarningsOf(docOf(text), only(capped))).toEqual([]);
  });

  it("is quiet where the manifest declares no cap", () => {
    expect(hashtagWarningsOf(docOf("#a #b #c #d"), only(provider()))).toEqual([]);
  });

  it("counts the text of the variant as it is written, in each channel on its own", () => {
    const doc = docOf("#a", variant({ channelId: "c1", override: "#a #b #c" }), variant({ channelId: "c2" }));
    expect(hashtagWarningsOf(doc, only(capped))).toEqual([{ channelId: "c1", count: 3, cap: 2 }]);
  });
});
