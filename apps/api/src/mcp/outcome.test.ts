import { TEXTS } from "@shoutory/core/reasons/en";
import { describe, expect, it } from "vitest";
import { Refusal } from "../errors/refusal.js";
import { failureOfRefusal } from "./call.js";
import { type OutcomeTarget, outcomeOfPost, titleOf } from "./outcome.js";
import { failureOf, type ToolFailure } from "./result.js";

describe("a refusal to stop someone else's post that is about to go out", () => {
  it("says who may stop it, and never asks for another key", () => {
    const body = { error: { message: "x", details: { reason: "publish_resolve_needed" } } };
    const failure = failureOf({ status: 403, headers: new Headers(), body });
    expect(failure?.nextStep).toContain("its author, an Admin or an Owner");
    expect(failure?.nextStep).not.toContain("key");
  });
});

describe("a refusal of a key that can no longer be used", () => {
  it.each([
    ["api_key_revoked", "connect this app again"],
    ["api_key_expired", "connect this app again"],
    // Connecting again does not help while the person has no access.
    ["api_key_inactive", "Ask the person to have their access restored, or to give this app a new key."],
  ] as const)("%s sends the agent to the person, not to a key page", (code, words) => {
    expect(failureOfRefusal(new Refusal(code, "x"))?.nextStep).toContain(words);
  });
});

describe("a refusal for a file's reject reason", () => {
  it("speaks the file's own words", () => {
    const failure = answered(422, { code: "unprocessable_content", details: { reason: "corrupt" } });
    expect(failure?.message).toBe(`${TEXTS["file.corrupt"].message} (corrupt)`);
  });
});

const answered = (status: number, error: Record<string, unknown>) =>
  failureOf({ status, headers: new Headers(), body: { error } });
const said = (failure: ToolFailure | undefined) => [failure?.code, failure?.message, failure?.nextStep];
const step = (code: keyof typeof TEXTS) => TEXTS[code].agent_next_step ?? TEXTS[code].next_step;
const INTERNAL = "a line written for the log";

describe("a tool's refusal speaks the catalogue's words", () => {
  it.each<[string, ToolFailure | undefined, unknown[]]>([
    [
      "a route's reason",
      answered(409, { code: "conflict", details: { reason: "post_in_flight" } }),
      ["conflict", `${TEXTS.post_in_flight.message} (post_in_flight)`, step("post_in_flight")],
    ],
    [
      "a route's refusal with no reason",
      answered(422, { code: "unprocessable_content" }),
      ["unprocessable", TEXTS.unprocessable_content.message, step("unprocessable_content")],
    ],
    [
      "a reason that is a code of the list",
      answered(403, { code: "forbidden", details: { reason: "agent_policy_required" } }),
      ["agent_policy_required", TEXTS.agent_policy_required.message, step("agent_policy_required")],
    ],
    [
      "a hidden thing",
      answered(404, { code: "not_found" }),
      ["not_found", TEXTS.not_found.message, step("not_found")],
    ],
    [
      "a spent allowance",
      answered(429, { code: "too_many_requests" }),
      ["rate_limited", TEXTS.too_many_requests.message, step("too_many_requests")],
    ],
    [
      "a refusal thrown here, whose own line stays in the log",
      failureOfRefusal(new Refusal("conflict", INTERNAL, { details: { reason: "post_in_flight" } })),
      ["conflict", `${TEXTS.post_in_flight.message} (post_in_flight)`, step("post_in_flight")],
    ],
    [
      "a revoked key",
      failureOfRefusal(new Refusal("api_key_revoked", INTERNAL)),
      ["unauthenticated", TEXTS.api_key_revoked.message, step("api_key_revoked")],
    ],
  ])("%s", (_what, failure, expected) => {
    expect(said(failure)).toEqual(expected);
  });
});

const target = (state: string, verified = false, presence = "present"): OutcomeTarget => ({
  state,
  verified,
  presence,
});
const sent = (presence: string) => target("published", true, presence);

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
    [
      "some parts out and another being checked",
      "publishing",
      [{ ...target("reconciling"), partsSent: 1, parts: 3 }],
      "unknown",
    ],
  ])("answers %s: %s with the targets given is %s", (_name, status, targets, expected) => {
    expect(outcomeOfPost(status, targets).outcome).toBe(expected);
  });

  it("tells an agent what to do about a post nobody can approve, and keeps it waiting", () => {
    const [waiting, stuck] = [false, true].map((unapprovable) =>
      outcomeOfPost("in_review", [target("needs_approval")], unapprovable),
    );
    expect(stuck?.outcome).toBe("waiting_for_approval");
    expect(stuck?.next_step).toContain(TEXTS.no_eligible_approver.message);
    expect(waiting?.next_step).toContain("Nothing more to do");
  });

  it("never says a unknown or needs-a-person outcome without a next step", () => {
    for (const state of ["needs_human", "unknown_external_state"]) {
      expect(outcomeOfPost("scheduled", [target(state)]).next_step.length).toBeGreaterThan(10);
    }
  });
});

describe("the outcome of a post that a plain status would misreport", () => {
  it("never says a post held after a restore will go out at its time", () => {
    const held = { ...target("scheduled"), restoreHeld: true };
    const answer = outcomeOfPost("scheduled", [held]);
    expect(answer.outcome).toBe("needs_a_person");
    expect(answer.next_step).toMatch(/restore/i);
  });

  it.each([
    ["delete", /still on the network/],
    ["edit", /old words/],
  ] as const)("never calls a post fine whose %s did not happen", (lapsed, words) => {
    const answer = outcomeOfPost("published", [{ ...target("failed"), lapsed }]);
    expect(answer.outcome).toBe("published");
    expect(answer.next_step).toMatch(words);
  });

  it("says of a thread with parts still to go that they are, never that it will go out whole", () => {
    const started = { ...target("pending"), partsSent: 1, parts: 3 };
    const answer = outcomeOfPost("scheduled", [started]);
    expect(answer.next_step).toMatch(/part/i);
    expect(answer.next_step).not.toContain("unschedule_post");
  });
});

describe("the outcome of a published post", () => {
  it.each([
    ["with a read-back on every target", "published", [target("published", true)]],
    ["with a receipt only", "published", [target("published", false)]],
    ["taken off every channel", "removed", [sent("removed_at_provider"), sent("removal_reported")]],
    ["taken off one channel", "published", [sent("removed_at_provider"), sent("present")]],
    ["with a removal under way", "published", [sent("removal_pending")]],
    ["with a removal not confirmed", "unknown", [sent("removed_at_provider"), sent("removal_unknown")]],
    ["with no target at all, never removed", "published", []],
  ])("%s is %s", (_name, expected, targets) => {
    expect(outcomeOfPost("published", targets).outcome).toBe(expected);
  });

  it.each([
    ["a removal is under way", [sent("removal_pending")], "A removal is under way. Check again in a minute."],
    [
      "some channels lost it",
      [sent("removed_at_provider"), sent("present")],
      "It was removed from some channels and is live on the others.",
    ],
  ])("says what comes next when %s", (_name, targets, expected) => {
    expect(outcomeOfPost("published", targets).next_step).toBe(expected);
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
