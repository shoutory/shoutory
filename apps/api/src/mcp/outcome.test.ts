import { describe, expect, it } from "vitest";
import { type OutcomeTarget, outcomeOfPost, titleOf } from "./outcome.js";

const target = (state: string, verified = false): OutcomeTarget => ({ state, verified });

describe("the outcome of a post", () => {
  it.each([
    ["a draft", "draft", [], "drafted"],
    ["changes requested", "changes_requested", [], "drafted"],
    ["waiting for an approver", "in_review", [], "waiting_for_approval"],
    ["scheduled", "scheduled", [target("scheduled")], "scheduled"],
    ["publishing now", "publishing", [target("publishing")], "scheduled"],
    ["failed", "failed", [target("failed")], "needs_a_person"],
    [
      "partly published",
      "partially_published",
      [target("published", true), target("failed")],
      "needs_a_person",
    ],
    ["archived", "archived", [], "refused"],
    ["published with a read-back on every target", "published", [target("published", true)], "published"],
    ["published with a receipt only", "published", [target("published", false)], "unknown"],
    ["published with no target at all", "published", [], "unknown"],
    [
      "a send that needs a person, whatever the post says",
      "scheduled",
      [target("needs_human")],
      "needs_a_person",
    ],
    [
      "a send of unknown state, whatever the post says",
      "published",
      [target("unknown_external_state", true)],
      "unknown",
    ],
    ["a status nobody listed", "something_new", [], "unknown"],
  ])("answers %s: %s with the targets given is %s", (_name, status, targets, expected) => {
    expect(outcomeOfPost(status, targets).outcome).toBe(expected);
  });

  it("never says a unknown or needs-a-person outcome without a next step", () => {
    for (const state of ["needs_human", "unknown_external_state"]) {
      expect(outcomeOfPost("scheduled", [target(state)]).next_step.length).toBeGreaterThan(10);
    }
  });
});

describe("the title of a post", () => {
  it.each([
    ["a line cut at the limit given", "a".repeat(200), 80, "a".repeat(80)],
    ["the same line cut at a longer limit", "a".repeat(200), 140, "a".repeat(140)],
    ["an emoji counted as one", "😀".repeat(100), 80, "😀".repeat(80)],
    ["white space folded and trimmed", "  one  two\tthree ", 80, "one two three"],
    ["only the first line that says something", "\n \n one\r\ntwo\nthree", 80, "one"],
    ["nothing to show", "   ", 80, "(no text)"],
    ["a value that is not text", 42, 80, "(no text)"],
  ])("%s", (_name, text, max, expected) => {
    expect(titleOf(text, max)).toBe(expected);
  });
});
