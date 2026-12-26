import { describe, expect, it } from "vitest";
import { type ApprovalNotice, type Facts, headlineOf } from "./post-facts";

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
