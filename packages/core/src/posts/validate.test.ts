import { describe, expect, it } from "vitest";
import type { Variant } from "../content/document.js";
import { type ChannelRules, validatePostRequest } from "./validate.js";

const CH = "11111111-1111-4111-8111-111111111111";
const MED = "22222222-2222-4222-8222-222222222222";
const rules = (over: Partial<ChannelRules> = {}): ChannelRules => ({
  capabilities: ["text", "image"],
  followUpRoles: ["thread_reply"],
  counting: { unit: "graphemes", urlWeight: 23 },
  limits: { textLength: { value: 10 }, mediaMaxCount: { value: 1 }, imageMaxBytes: { value: 1000 } },
  ...over,
});
const variant = (over: Partial<Variant> = {}): Variant => ({
  channel_id: CH,
  locale: null,
  post_type: "text",
  text: "hello",
  parts: [],
  settings: {},
  media: [],
  ...over,
});
const medium = { alt_text: null, crop: null };
const ready = new Map([[MED, { mime: "image/png", bytes: 500, width: 10, height: 10 }]]);

function check(variants: Variant[], channel = rules(), media = ready) {
  return validatePostRequest(variants, new Map([[CH, channel]]), media);
}
const issuesOf = (variants: Variant[], channel = rules(), media = ready) =>
  check(variants, channel, media).channels[0]?.issues;

describe("the verdict of one post request", () => {
  it("is valid, with counted lengths, for a post inside every limit", () => {
    const verdict = check([variant()]);
    expect(verdict).toEqual({
      valid: true,
      channels: [
        {
          channel_id: CH,
          valid: true,
          issues: [],
          counts: [{ field: "text", counted_length: 5, limit: 10 }],
        },
      ],
    });
  });
});

const noFile = { code: "empty", field: "media", fix_hint: "add_content" };

describe("what makes a variant invalid", () => {
  it.each([
    [
      "a text over the limit counts graphemes, an emoji as one",
      variant({ text: "😀".repeat(11) }),
      [{ code: "too_long", field: "text", limit: 10, actual: 11, fix_hint: "shorten_text" }],
    ],
    [
      "a link counts as the manifest's weight, not its length",
      variant({ text: "https://example.test/a-very-long-address-indeed" }),
      [{ code: "too_long", field: "text", limit: 10, actual: 23, fix_hint: "shorten_text" }],
    ],
    [
      "an Arabic text is counted by graphemes",
      variant({ text: "مرحبا بالعالم كله" }),
      [{ code: "too_long", field: "text", limit: 10, actual: 17, fix_hint: "shorten_text" }],
    ],
    [
      "a part over the limit names its index",
      variant({ parts: [{ kind: "thread_reply", text: "x".repeat(11) }] }),
      [
        {
          code: "too_long",
          field: "parts",
          part_index: 0,
          limit: 10,
          actual: 11,
          fix_hint: "shorten_text",
        },
      ],
    ],
    [
      "no text and no media is empty",
      variant({ text: "  " }),
      [{ code: "empty", field: "text", fix_hint: "add_content" }],
    ],
    [
      "a part kind the channel does not take is an unsupported type",
      variant({ parts: [{ kind: "first_comment", text: "x" }] }),
      [{ code: "unsupported", field: "post_type", fix_hint: "change_post_type" }],
    ],
    [
      "a post type no capability covers is unsupported",
      variant({ post_type: "video" }),
      [{ code: "unsupported", field: "post_type", fix_hint: "change_post_type" }, noFile],
    ],
    [
      "a variable left in the text is named",
      variant({ text: "hi {{a}}" }),
      [{ code: "variable_unresolved", field: "text", fix_hint: "fill_variable" }],
    ],
  ])("%s", (_name, one, expected) => {
    expect(issuesOf([one])).toEqual(expected);
  });
});

describe("a picture or video post with no file of its kind", () => {
  const channel = rules({ capabilities: ["text", "image", "video"] });
  const one = [{ media_id: MED, ...medium }];
  it.each([
    ["a picture post", "image", [], [noFile]],
    ["several pictures", "multi_image", [], [noFile]],
    ["a video post", "video", [], [noFile]],
    ["a video post holding a picture alone", "video", one, [noFile]],
    ["a video post whose file is not read yet", "video", [{ media_id: CH, ...medium }], []],
    ["a text post", "text", [], []],
  ] as const)("%s", (_name, post_type, media, expected) => {
    const found = issuesOf([variant({ post_type, media: [...media] })], channel);
    expect(found?.filter((issue) => issue.code === "empty")).toEqual(expected);
  });
});

describe("what the counting sees", () => {
  it("counts a mention as the channel renders it", () => {
    const channel = rules({ mentionSyntax: { template: "@{handle}.example.test" } });
    expect(
      check([variant({ text: "{{mention:ann}}" })], channel).channels[0]?.counts[0]?.counted_length,
    ).toBe("@ann.example.test".length);
  });
});

describe("the media and the channels of one post request", () => {
  it.each([
    [
      "more files than the channel takes",
      variant({
        post_type: "multi_image",
        media: [
          { media_id: MED, ...medium },
          { media_id: MED, ...medium },
        ],
      }),
      ready,
      { code: "too_many", field: "media", limit: 1, actual: 2, fix_hint: "reduce_media" },
    ],
    [
      "a moving file over the channel's size",
      variant({ post_type: "image", media: [{ media_id: MED, ...medium }] }),
      new Map([[MED, { mime: "image/gif", bytes: 5000, width: 10, height: 10 }]]),
      { code: "media_unavailable", field: "media", fix_hint: "replace_media" },
    ],
    [
      "a file that is not ready",
      variant({ post_type: "image", media: [{ media_id: MED, ...medium }] }),
      new Map(),
      { code: "media_unavailable", field: "media", fix_hint: "replace_media" },
    ],
  ])("%s", (_name, one, media, expected) => {
    expect(issuesOf([one], rules(), media)).toContainEqual(expected);
  });

  it("takes a still picture over the channel's size, which goes as a smaller copy", () => {
    const large = new Map([[MED, { mime: "image/png", bytes: 5000, width: 10, height: 10 }]]);
    const one = variant({ post_type: "image", media: [{ media_id: MED, ...medium }] });
    expect(issuesOf([one], rules(), large)).toEqual([]);
  });

  it("is invalid when any channel is, names each channel, and keeps the issues of one variant apart", () => {
    const other = "33333333-3333-4333-8333-333333333333";
    const verdict = validatePostRequest(
      [variant(), variant({ channel_id: other, text: "x".repeat(11) })],
      new Map([
        [CH, rules()],
        [other, rules()],
      ]),
      ready,
    );
    expect(verdict.valid).toBe(false);
    expect(verdict.channels.map((c) => [c.channel_id, c.valid])).toEqual([
      [CH, true],
      [other, false],
    ]);
  });
});

const limited = (...rows: [string, number][]) => ({
  ...rules().limits,
  ...Object.fromEntries(rows.map(([name, value]) => [name, { value }])),
});
const two = [MED, MED].map((media_id) => ({ media_id, ...medium }));
const one = [{ media_id: MED, ...medium }];
const photo = (over: Partial<Variant> = {}) => variant({ post_type: "image", media: one, ...over });
const described = photo({ media: [{ media_id: MED, alt_text: "abcd", crop: null }] });
const files = variant({ post_type: "multi_image", media: two });
const file = (mime: string) => new Map([[MED, { mime, bytes: 500, width: 10, height: 10 }]]);
const video = { capabilities: ["text", "image", "video"] };
const tooLong = (field: string, most: number, actual: number, more = {}) => ({
  code: "too_long",
  field,
  ...more,
  limit: most,
  actual,
  fix_hint: "shorten_text",
});
const tooMany = (most: number, actual: number) => ({
  code: "too_many",
  field: "media",
  limit: most,
  actual,
  fix_hint: "reduce_media",
});
const refusedFile = { code: "media_unavailable", field: "media", fix_hint: "replace_media" };
const warned = { settingsInTextLimit: ["warning"] };

const LIMIT_ROWS = [
  [
    "a text over the byte limit",
    variant({ text: "ééé" }),
    { limits: limited(["textBytes", 5]) },
    ready,
    [tooLong("text", 5, 6)],
  ],
  [
    "a text with a file over the caption limit",
    photo({ text: "abcde" }),
    { limits: limited(["captionLength", 4]) },
    ready,
    [tooLong("text", 4, 5)],
  ],
  [
    "a text with no file is no caption",
    variant({ text: "abcde" }),
    { limits: limited(["captionLength", 4]) },
    ready,
    [],
  ],
  [
    "a counted setting adds to the text, its link at full length",
    variant({ text: "abcde", settings: { warning: "http://a.test" } }),
    warned,
    ready,
    [tooLong("text", 10, 18)],
  ],
  [
    "a counted setting adds to every part",
    variant({
      text: "a",
      settings: { warning: "w".repeat(5) },
      parts: [{ kind: "thread_reply", text: "abcdef" }],
    }),
    warned,
    ready,
    [tooLong("parts", 10, 11, { part_index: 0 })],
  ],
  [
    "a description over its limit",
    described,
    { limits: limited(["altTextLength", 3]) },
    ready,
    [tooLong("media", 3, 4)],
  ],
  ["a description where none is carried", described, { limits: limited(["altTextLength", 0]) }, ready, []],
  [
    "files over the request size together",
    files,
    { limits: limited(["mediaMaxCount", 4], ["requestMaxBytes", 999]) },
    ready,
    [{ ...tooMany(999, 1000), code: "too_large" }],
  ],
  [
    "two videos where one is taken",
    files,
    { ...video, limits: limited(["mediaMaxCount", 4], ["videoMaxCount", 1]) },
    file("video/mp4"),
    [tooMany(1, 2)],
  ],
  [
    "a video beside another file where it goes alone",
    files,
    { ...video, limits: limited(["mediaMaxCount", 4], ["mediaMaxCountWithVideo", 1]) },
    file("video/mp4"),
    [tooMany(1, 2)],
  ],
  [
    "an animation beside another file where it goes alone",
    files,
    { limits: limited(["mediaMaxCount", 4], ["mediaMaxCountWithAnimation", 1]) },
    file("image/gif"),
    [tooMany(1, 2)],
  ],
  ["a type the channel does not take", photo(), { mediaTypes: ["image/jpeg"] }, ready, [refusedFile]],
] as const;

describe("the limits of a caption, a warning, a description and a set of files", () => {
  it.each(LIMIT_ROWS)("%s", (_name, one, over, media, expected) => {
    expect(issuesOf([one], rules(over), media)).toEqual(expected);
  });
});

describe("the hints of a verdict", () => {
  it("answers every issue with a code and a hint from the closed lists", () => {
    const verdict = check([
      variant({
        text: "😀".repeat(11),
        post_type: "video",
        parts: [{ kind: "first_comment", text: "{{a}}" }],
      }),
    ]);
    const pairs = verdict.channels.flatMap((c) => c.issues.map((i) => `${i.code}:${i.fix_hint}`));
    expect(pairs.sort()).toEqual([
      "empty:add_content",
      "too_long:shorten_text",
      "unsupported:change_post_type",
      "variable_unresolved:fill_variable",
    ]);
  });
});
