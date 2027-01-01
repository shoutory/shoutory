import { describe, expect, it } from "vitest";
import {
  canonicalLocale,
  countersOf,
  type Doc,
  fromDraft,
  hashtagWarningsOf,
  issuesOf,
  localeOnlyChange,
  MAX_VARIANTS,
  type Provider,
  revertLocales,
  substitute,
  toDraft,
  type VariantDoc,
  variantKey,
  withChannels,
  withLanguage,
} from "./composer-data";

const provider = (change: Partial<Provider> = {}): Provider => ({
  warning_setting: null,
  sensitive_setting: null,
  id: "net",
  display_name: "Net",
  lifecycle: "ga",
  capabilities: ["text"],
  counting: { unit: "graphemes" },
  limits: { text_length: 30 },
  follow_up_roles: ["thread_reply", "first_comment"],
  follow_ups_are_messages: false,
  settings_in_text_limit: [],
  edit_settings: [],
  settings: [],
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
      { channelId: "c1", variant: "c1", key: "text", reason: "variable_unresolved", names: ["name"] },
      {
        channelId: "c1",
        variant: "c1",
        key: "parts.0",
        reason: "variable_unresolved",
        names: ["shop", "name"],
      },
    ]);
  });

  it("is clear once the values are written in, and counts the values: a long value is over the limit", () => {
    const doc = docOf("Hi {{name}}");
    const long = { name: "x".repeat(40) };
    expect(issuesOf(substitute(doc, { name: "Sara" }), only(provider()))).toEqual([]);
    expect(issuesOf(substitute(doc, long), only(provider()))).toEqual([
      { channelId: "c1", variant: "c1", key: "text", reason: "too_long", over: 13 },
    ]);
  });
});

describe("the files of a post counted by their kind", () => {
  const made = provider({
    capabilities: ["text", "image", "video"],
    limits: { media_max_count: 4, video_max_count: 1, media_max_count_with_animation: 1 },
  });
  const withFiles = (...ids: string[]): Doc => ({
    ...docOf("hi", variant({ postType: ids.includes("v1") ? "video" : "multi_image" })),
    baseMedia: ids.map((media_id) => ({ media_id, alt_text: null, crop: null })),
  });
  const facts = new Map([
    ["v1", { mime: "video/mp4" }],
    ["v2", { mime: "video/mp4" }],
    ["gif", { mime: "image/gif" }],
    ["png", { mime: "image/png" }],
  ]);

  it.each([
    ["two videos", ["v1", "v2"], ["too_many"]],
    ["a GIF beside a photo", ["gif", "png"], ["too_many"]],
    ["one video", ["v1"], []],
    ["two photos", ["png", "png"], []],
  ])("%s", (_name, ids, reasons) => {
    expect(issuesOf(withFiles(...ids), only(made), facts).map((issue) => issue.reason)).toEqual(reasons);
  });

  it.each([
    ["a GIF beside a photo", ["gif", "png"], [true]],
    ["two videos", ["v1", "v2"], [false]],
  ])("says a GIF goes alone only of %s", (_name, ids, alone) => {
    const found = issuesOf(withFiles(...ids), only(made), facts);
    expect(found.map((issue) => issue.gifAlone === true)).toEqual(alone);
  });
});

describe("the hashtag cap of a channel", () => {
  const capped = provider({ limits: { text_length: 500, hashtag_max_count: 2 } });
  it("names the channel, the count and the cap when the text holds more, and never blocks", () => {
    const doc = docOf("#a #b #c");
    expect(hashtagWarningsOf(doc, only(capped))).toEqual([
      { channelId: "c1", variant: "c1", count: 3, cap: 2 },
    ]);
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
    expect(hashtagWarningsOf(doc, only(capped))).toEqual([
      { channelId: "c1", variant: "c1", count: 3, cap: 2 },
    ]);
  });
});

describe("the languages of one channel", () => {
  it.each([
    ["en", "en"],
    ["EN-us", "en-US"],
    ["ar", "ar"],
    ["fr-ca", "fr-CA"],
    ["fr_CA!", undefined],
    ["e", undefined],
    ["", undefined],
    ["en us", undefined],
  ])("reads %j as the language tag %j", (typed, expected) => {
    expect(canonicalLocale(typed)).toBe(expected);
  });
});

describe("a language added to a channel an answer marks", () => {
  it("names the answers its channel is marked by, as the server would give it", () => {
    const doc = docOf(
      "Hi",
      variant({ locale: "en", aiIds: ["one"] }),
      variant({ locale: "fr", aiIds: ["two", "one"] }),
      variant({ channelId: "c2", aiIds: ["three"] }),
    );
    expect(withLanguage(doc, "c1~en", "ar").variants.at(-1)?.aiIds).toEqual(["one", "two"]);
  });
});

describe("the variants of one channel", () => {
  it("keeps two variants of one channel apart by language, and a variant with no language by the channel alone", () => {
    expect(variantKey(variant())).toBe("c1");
    expect(variantKey(variant({ locale: "ar" }))).not.toBe(variantKey(variant({ locale: "en" })));
  });

  it("adds a variant of the same channel in another language, and never the same language twice", () => {
    const once = withLanguage(
      docOf(
        "Hi",
        variant({
          locale: "en",
          postType: "video",
          settings: { a: 1 },
          mediaOverride: [{ media_id: "m", alt_text: null, crop: null }],
        }),
      ),
      "c1~en",
      "ar",
    );
    expect(once.variants.map((one) => [one.channelId, one.locale])).toEqual([
      ["c1", "en"],
      ["c1", "ar"],
    ]);
    expect(withLanguage(once, "c1~en", "ar")).toBe(once);
    const added = once.variants[1];
    expect([added?.override, added?.mediaOverride, added?.settings, added?.postType]).toEqual([
      "",
      [],
      {},
      "text",
    ]);
  });

  it("adds no variant past the cap", () => {
    const full = docOf(
      "Hi",
      ...Array.from({ length: MAX_VARIANTS }, (_, at) => variant({ channelId: `c${at}` })),
    );
    expect(withLanguage(full, "c0", "ar")).toBe(full);
  });

  it("puts the saved languages back by the saved keys, whatever the order, and leaves the text as typed", () => {
    const saved = JSON.stringify(docOf("Hi", variant({ locale: "en" }), variant({ channelId: "c2" })));
    const typed = docOf(
      "Hi",
      variant({ channelId: "c2", locale: "ar" }),
      variant({ locale: "fr", override: "Salut" }),
    );
    const back = revertLocales(typed, saved);
    expect(back.variants.map((one) => [one.channelId, one.locale, one.override])).toEqual([
      ["c2", null, null],
      ["c1", "en", "Salut"],
    ]);
  });
});

describe("a variant with a link card", () => {
  const card = { uri: "https://a.example/x", title: "A page", description: "" };
  const photo = { media_id: "m1", alt_text: null, crop: null };

  it.each([
    ["kept while it has no files", [], card],
    ["gone once it has files of its own", [photo], undefined],
  ])("is saved as it was opened: %s", (_name, files, sent) => {
    const draft = toDraft(fromDraft(toDraft(docOf("Hi", variant({ card })))));
    expect(draft.variants[0]?.card).toEqual(card);
    const doc = docOf("Hi", variant({ card, mediaOverride: files }));
    expect(toDraft(doc).variants[0]?.card).toEqual(sent);
  });
});

describe("the AI mark of a channel's version", () => {
  const mark = { level: "full", generation_ids: ["0190a000-0000-7000-8000-000000000001"] };
  const opened = () => {
    const stored = toDraft(docOf("Hi", variant())).variants[0];
    return { variants: [{ ...stored, ai_assisted: mark }] } as unknown as Parameters<typeof fromDraft>[0];
  };

  it("keeps the ids of a draft it opened and saves back", () => {
    const saved = toDraft(fromDraft(opened())).variants[0] as { ai_assisted?: { generation_ids: string[] } };
    expect(saved.ai_assisted?.generation_ids).toEqual(mark.generation_ids);
  });

  it("gives the ids of the shared text to a channel that takes it", () => {
    const other = "0190a000-0000-7000-8000-00000000000b";
    const doc = withChannels(fromDraft(opened()), [fromDraft(opened()).variants[0]?.channelId ?? "", other]);
    const added = toDraft(doc).variants[1] as { ai_assisted?: { generation_ids: string[] } };
    expect(added.ai_assisted?.generation_ids).toEqual(mark.generation_ids);
  });

  it("keeps the ids through an edit of the text", () => {
    const doc = { ...fromDraft(opened()), base: "Hi there" };
    const saved = toDraft(doc).variants[0] as { ai_assisted?: { generation_ids: string[] } };
    expect(saved.ai_assisted?.generation_ids).toEqual(mark.generation_ids);
  });
});

describe("a change of language alone", () => {
  it.each([
    ["a language changed", [variant({ locale: "fr" })], true],
    ["nothing changed", [variant({ locale: "en" })], false],
    ["a channel removed", [], false],
    ["a channel added", [variant({ locale: "en" }), variant({ channelId: "c2" })], false],
    ["a language added", [variant({ locale: "en" }), variant({ locale: "ar" })], false],
  ])("tells a change of language alone from other changes: %s", (_name, now, only) => {
    const saved = JSON.stringify(docOf("Hi", variant({ locale: "en" })));
    expect(localeOnlyChange({ base: "Hi", baseMedia: [], variants: now }, saved)).toBe(only);
  });
});
