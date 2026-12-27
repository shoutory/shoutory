import { describe, expect, it } from "vitest";
import { type ApprovalNotice, type Facts, flavourOf, headlineOf } from "./post-facts";

const facts = (change: Partial<Facts>): Facts => ({
  scheduleState: "needs_approval",
  presence: "present",
  publishedAt: null,
  state: null,
  kind: null,
  reason: null,
  effect: null,
  partIndex: 0,
  outcome: null,
  holdReason: null,
  dueAt: null,
  ...change,
});
const waiting = facts({});
const failed = facts({ scheduleState: "settled", state: "failed" });
const needsAttention = facts({ scheduleState: "settled", state: "needs_human" });
const notice = (kind: ApprovalNotice["kind"]): ApprovalNotice => ({ kind, request_id: "r1", note: null });

// A delete or an edit that did not happen leaves the post on the channel: nothing about it says it never went out.
describe("a delete or an edit that did not happen", () => {
  const live = (kind: string, state: string) =>
    facts({ scheduleState: "settled", publishedAt: "2026-11-28T08:00:00.000Z", kind, state });

  it.each(["delete", "edit"].flatMap((kind) => ["failed", "missed"].map((state) => [kind, state] as const)))(
    "a %s that %s leaves the post published",
    (kind, state) => {
      expect(headlineOf("published", [live(kind, state)]).key).toBe("published");
    },
  );

  it.each(["delete", "edit"])("a %s past its time is never offered as a post to publish late", (kind) => {
    const operation = {
      id: "o1",
      kind,
      state: "missed",
      effect: "none",
      reason_code: null,
      part_index: 0,
      resolutions: [],
    };
    expect(flavourOf(operation)).not.toBe("past_due");
  });
});

describe("a channel that is still sending, or was given a new time", () => {
  it.each<[string, Partial<Facts>, string]>([
    ["only the first part out", { scheduleState: "in_progress", state: "published" }, "publishing"],
    ["a missed send given a new time", { scheduleState: "scheduled", state: "missed" }, "scheduled"],
    [
      "a missed send sent for approval again",
      { scheduleState: "needs_approval", state: "missed" },
      "in_review",
    ],
  ])("%s reads %s", (_name, change, key) => {
    expect(headlineOf("scheduled", [facts(change)]).key).toBe(key);
  });
});

describe("the headline of a post that was sent back", () => {
  it.each<[string, string, Facts[], ApprovalNotice | null, string]>([
    ["changes asked for", "changes_requested", [waiting], notice("changes_requested"), "changes_requested"],
    ["rejected", "changes_requested", [waiting], notice("rejected"), "rejected"],
    ["waiting for an answer", "in_review", [waiting], null, "in_review"],
    [
      "changes asked for beside a failed channel",
      "changes_requested",
      [failed, waiting],
      notice("changes_requested"),
      "changes_requested",
    ],
    [
      "changes asked for beside a channel that needs attention",
      "changes_requested",
      [needsAttention, waiting],
      notice("changes_requested"),
      "needs_attention",
    ],
    [
      "no approver beside a channel that needs attention",
      "in_review",
      [needsAttention, waiting],
      notice("no_approver"),
      "needs_attention",
    ],
  ])("%s", (_title, status, targets, said, key) => {
    expect(headlineOf(status, targets, said).key).toBe(key);
  });
});
