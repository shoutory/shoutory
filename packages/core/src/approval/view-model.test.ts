import { describe, expect, it } from "vitest";
import { buildVariantViews, decideAnswer, decideInput } from "./view-model.js";

const CHANNEL = "0191a000-0000-7000-8000-00000000000c";
const VARIANT = "0191a000-0000-7000-8000-00000000000d";
const MEDIUM = "0191a000-0000-7000-8000-00000000000e";

const target = {
  variant_id: VARIANT,
  channel_id: CHANNEL,
  locale: null,
  post_type: "image",
  local_due: "2099-06-01T09:00:00",
  due_tz: "Africa/Cairo",
  due_at: "2099-06-01T06:00:00.000Z",
};
const channels = { [CHANNEL]: { display_name: "Studio", handle: "@studio" } };
const snapshot = (draft: Record<string, unknown>, resolved: Record<string, unknown>) => ({
  version: 1,
  draft: {
    variants: [
      {
        channel_id: CHANNEL,
        locale: null,
        post_type: "image",
        text: "hello",
        parts: [],
        settings: {},
        media: [],
        ...draft,
      },
    ],
  },
  resolved: {
    variants: [{ channel_id: CHANNEL, locale: null, settings: {}, ...resolved }],
    media: {},
    manifestDigest: {},
  },
});

describe("what the approver reads of each target", () => {
  it("a setting the draft left out is shown as default and one set to the default value as set; alt text and crop are listed per medium", () => {
    const [view] = buildVariantViews(
      snapshot(
        {
          settings: { first_comment: "yes", visibility: "public" },
          media: [
            { media_id: MEDIUM, alt_text: "a chart", crop: { x: 1 } },
            { media_id: CHANNEL, alt_text: null, crop: null },
          ],
        },
        {
          settings: { first_comment: "yes", visibility: "public", link_preview: true, language: "en" },
          fit: { [MEDIUM]: "fit-9-9" },
        },
      ),
      [target],
      channels,
    );
    expect(view?.settings).toEqual([
      { key: "first_comment", value: "yes", source: "set" },
      { key: "language", value: "en", source: "default" },
      { key: "link_preview", value: true, source: "default" },
      { key: "visibility", value: "public", source: "set" },
    ]);
    // The fixture's resolved block sends the first file as a smaller copy.
    expect(view?.media).toEqual([
      { media_id: MEDIUM, alt_text: "a chart", crop: { x: 1 }, profile: "fit-9-9" },
      { media_id: CHANNEL, alt_text: null, crop: null },
    ]);
    expect(view?.channel).toEqual({ id: CHANNEL, display_name: "Studio", handle: "@studio" });
    expect(view?.schedule).toEqual({
      local_due: "2099-06-01T09:00:00",
      due_tz: "Africa/Cairo",
      due_at: "2099-06-01T06:00:00.000Z",
    });
  });

  it("the text and follow-up parts are what the provider is sent where the resolved block differs from the draft", () => {
    const [view] = buildVariantViews(
      snapshot(
        { text: "hi @friend", parts: [{ kind: "thread_reply", text: "more" }] },
        { text: "hi @friend-handle", parts: [{ text: "more, resolved" }] },
      ),
      [target],
      channels,
    );
    expect([view?.text, view?.parts]).toEqual([
      "hi @friend-handle",
      [{ kind: "thread_reply", text: "more, resolved" }],
    ]);
  });

  it.each([
    ["the resolved block leaves the text out", {}, true],
    ["the resolved text equals the draft text", { text: "hello" }, true],
    ["the resolved text differs from the draft text", { text: "hello @friend-handle" }, false],
  ])("marks whether the shown text is the draft's when %s", (_name, resolved, expected) => {
    const [view] = buildVariantViews(snapshot({}, resolved), [target], channels);
    expect(view?.text_is_draft).toBe(expected);
  });

  it("a target the snapshot does not hold is refused, never shown empty", () => {
    expect(() =>
      buildVariantViews(snapshot({}, {}), [{ ...target, channel_id: MEDIUM }], channels),
    ).toThrow();
  });
});

describe("what the approver reads of a target that no longer has a time", () => {
  it("is no schedule, never empty words in its place", () => {
    const untimed = { ...target, local_due: null, due_tz: null, due_at: null };
    const [view] = buildVariantViews(snapshot({}, {}), [untimed], channels);
    expect(view?.schedule).toBeNull();
  });
});

describe("what the approver reads of a link card", () => {
  it("is shown as it was saved, and a variant without one has no card", () => {
    const card = {
      uri: "https://a.example/x",
      title: "A title",
      description: "About it",
      image: { media_id: MEDIUM, sha256: "ab".repeat(32) },
    };
    const [carded] = buildVariantViews(snapshot({ card }, {}), [target], channels);
    const [plain] = buildVariantViews(snapshot({}, {}), [target], channels);
    expect([carded?.card, plain && "card" in plain]).toEqual([card, false]);
  });
});

describe("a decision before it is sent", () => {
  it("an approval needs no note and a note is trimmed", () => {
    expect(decideInput.parse({ decision: "approve" })).toEqual({ decision: "approve" });
    expect(decideInput.parse({ decision: "reject", note: "  off brand " })).toEqual({
      decision: "reject",
      note: "off brand",
    });
  });

  it("an unknown outcome is not parsed as success", () => {
    expect(decideAnswer.safeParse({ outcome: "approved", request_state: "approved" }).success).toBe(true);
    expect(decideAnswer.safeParse({ outcome: "published", request_state: "approved" }).success).toBe(false);
    expect(decideAnswer.safeParse({ request_state: "approved" }).success).toBe(false);
  });
});
