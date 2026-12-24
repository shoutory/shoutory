import { describe, expect, it } from "vitest";
import { type Comment, canApply, pickAnchor } from "./comment-data";

const VARIANT = { channel_id: "0190a000-0000-7000-8000-0000000000d1", locale: null };

describe("the anchor of a selection", () => {
  it("counts code points, so an emoji in front does not shift the range", () => {
    const text = "\u{1F600}\u{1F600} the quick fox";
    const start = text.indexOf("quick");
    expect(pickAnchor(text, start, start + 5, VARIANT)).toEqual({
      kind: "anchor",
      anchor: { variant: VARIANT, start: 7, end: 12, quote: "quick" },
    });
  });

  it.each([
    ["nothing selected", "the quick fox", 4, 4, "empty"],
    ["only spaces selected", "the  quick fox", 3, 5, "empty"],
    ["more than 500 characters selected", "a".repeat(600), 0, 501, "too_long"],
  ])("answers %s", (_name, text, start, end, kind) => {
    expect(pickAnchor(text, start, end, VARIANT)).toEqual({ kind });
  });

  it("takes exactly 500 characters", () => {
    expect(pickAnchor("a".repeat(600), 0, 500, VARIANT).kind).toBe("anchor");
  });
});

describe("when a suggestion can be applied", () => {
  const open: Comment = {
    id: "c1",
    version_id: "v1",
    anchor: { variant: VARIANT, start: 4, end: 9, quote: "quick" },
    anchor_state: "current",
    author_kind: "member",
    author_name: null,
    visibility: "team",
    can_change_visibility: true,
    can_edit: true,
    can_delete: true,
    edited_at: null,
    body: "better",
    suggestion: { replacement: "slow" },
    applied_version_id: null,
    resolved_at: null,
    created_at: "2026-12-04T10:00:00.000Z",
  };

  it.each([
    ["an open suggestion on text that is where it was", open, true],
    ["text that moved", { ...open, anchor_state: "moved" as const }, false],
    ["text that changed", { ...open, anchor_state: "text_changed" as const }, false],
    ["a resolved suggestion", { ...open, resolved_at: "2026-12-04T11:00:00.000Z" }, false],
    ["an applied suggestion", { ...open, applied_version_id: "v2" }, false],
    ["a comment that is not a suggestion", { ...open, suggestion: null }, false],
  ])("%s", (_name, comment, expected) => {
    expect(canApply(comment)).toBe(expected);
  });
});
