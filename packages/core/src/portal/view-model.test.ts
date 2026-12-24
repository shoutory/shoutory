import { describe, expect, it } from "vitest";
import type { VariantView } from "../approval/view-model.js";
import { anchorForRange, portalCommentOf } from "./view-model.js";

const view = (channel: string, locale: string | null, text: string, draft = true): VariantView => ({
  variant_id: "0190a000-0000-7000-8000-0000000000a1",
  channel: { id: channel, display_name: "a channel", handle: null },
  locale,
  post_type: "text",
  text,
  text_is_draft: draft,
  parts: [],
  settings: [],
  media: [],
  schedule: { local_due: "2099-01-01T09:00:00", due_tz: "UTC", due_at: "2099-01-01T09:00:00Z" },
});

const ONE = "0190a000-0000-7000-8000-000000000001";
const TWO = "0190a000-0000-7000-8000-000000000002";
const VIEWS = [view(ONE, null, "hello world"), view(TWO, "ar", "second text", false)];

describe("a variant number and the stored anchor", () => {
  it("maps the number to the channel and locale of the variant, and back", () => {
    const stored = anchorForRange(VIEWS, { variant: 0, start: 6, end: 11, quote: "world" });
    expect(stored).toEqual({
      variant: { channel_id: ONE, locale: null },
      start: 6,
      end: 11,
      quote: "world",
    });
    const row = {
      id: ONE,
      body: "a note",
      anchor: stored,
      resolved: false,
      created_at: "2099-01-01T09:00:00Z",
      mine: true,
      from_team: false,
      edited: false,
    };
    expect(portalCommentOf(row, VIEWS).anchor).toEqual({ variant: 0, start: 6, end: 11, quote: "world" });
  });

  it.each([
    ["a number outside the list", { variant: 5, start: 0, end: 5, quote: "hello" }],
    ["a text that is not the draft", { variant: 1, start: 0, end: 6, quote: "second" }],
    ["a quote that is not the slice", { variant: 0, start: 0, end: 5, quote: "jello" }],
  ])("gives no anchor for %s", (_title, picked) => {
    expect(anchorForRange(VIEWS, picked)).toBeNull();
  });
});
