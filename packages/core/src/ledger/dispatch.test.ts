import { describe, expect, it } from "vitest";
import { backoffSeconds, type CallResult, type DispatchFacts, pollMove, resultMove } from "./dispatch.js";

const FACTS: DispatchFacts = {
  retryAfterMaxSeconds: 900,
  unverifiedHorizonDays: 30,
  readBackMode: "A",
  attemptCount: 1,
  latenessLeftSeconds: 7_200,
  refusals: 0,
  jitter: 0,
};
const sent = (over: Partial<CallResult>): CallResult => ({ ok: false, effect: "none", ...over });

describe("backoffSeconds", () => {
  it.each([
    [1, 60],
    [2, 300],
    [3, 900],
    [4, 3_600],
    [5, 21_600],
    [40, 21_600],
  ])("step %i waits %i seconds", (step, seconds) => {
    expect(backoffSeconds(step)).toBe(seconds);
  });
});

// [what the adapter answered, the facts that differ from FACTS, the move]
const MOVES: [string, CallResult, Partial<DispatchFacts>, object][] = [
  [
    "an answer with an id is published on a receipt",
    { ok: true, effect: "confirmed", externalId: "p-1", permalink: "https://x.test/p-1" },
    {},
    {
      row: 17,
      to: "published",
      evidence: {
        kind: "accepted",
        level: "receipt",
        outcome_kind: "post",
        refs: { source: "adapter", external_id: "p-1", permalink: "https://x.test/p-1" },
      },
    },
  ],
  [
    "a success with no id is an unknown outcome, never a receipt",
    { ok: true, effect: "confirmed" },
    {},
    { row: 22, to: "unknown_external_state", checkInSeconds: 60, horizonDays: 30 },
  ],
  [
    "an error that may have sent is unknown",
    sent({ effect: "possible", errorClass: "unknown" }),
    {},
    { row: 22, to: "unknown_external_state", checkInSeconds: 60, horizonDays: 30 },
  ],
  [
    "an unknown on a provider that cannot read back is due at once",
    sent({ effect: "possible", errorClass: "unknown" }),
    { readBackMode: "E" },
    { row: 22, to: "unknown_external_state", checkInSeconds: 0, horizonDays: 30 },
  ],
  [
    "a failure before the send waits as a refusal does",
    sent({ errorClass: "retryable_before_send" }),
    { attemptCount: 3, refusals: 2 },
    { row: 19, to: "retry_wait", waitSeconds: 300 },
  ],
  [
    "a revoked grant retries on the back-off, and the pre-flight of the next claim parks it if the revocation is confirmed",
    sent({ errorClass: "auth_revoked" }),
    {},
    { row: 19, to: "retry_wait", waitSeconds: 60 },
  ],
  [
    "a revoked grant on a call that may have sent is unknown, never a retry",
    sent({ effect: "possible", errorClass: "auth_revoked" }),
    {},
    { row: 22, to: "unknown_external_state", checkInSeconds: 60, horizonDays: 30 },
  ],
  [
    "a permanent failure ends the operation",
    sent({ errorClass: "permanent" }),
    {},
    { row: 20, to: "failed" },
  ],
  [
    "a rate limit that fits the maximum puts the publish back in its place",
    sent({ errorClass: "rate_limited", retryAfterMs: 30_000 }),
    {},
    { row: 19, to: "pending", waitSeconds: 30 },
  ],
  [
    "a rate limit beyond the maximum pauses with a cooldown",
    sent({ errorClass: "rate_limited", retryAfterMs: 2_000_000 }),
    {},
    { row: 21, to: "paused", reasonCode: "provider_cooldown", waitSeconds: 2_000 },
  ],
  [
    "a rate limit beyond what is left of the window pauses",
    sent({ errorClass: "rate_limited", retryAfterMs: 60_000 }),
    { latenessLeftSeconds: 10 },
    { row: 21, to: "paused", reasonCode: "provider_cooldown", waitSeconds: 60 },
  ],
  [
    "a rate limit with no delay waits on the ladder of refusals, not a second",
    sent({ errorClass: "rate_limited" }),
    { attemptCount: 3, refusals: 2 },
    { row: 19, to: "pending", waitSeconds: 300 },
  ],
  [
    "a rate limit with no delay and less of the window left than its wait pauses with a cooldown",
    sent({ errorClass: "rate_limited" }),
    { latenessLeftSeconds: 10 },
    { row: 21, to: "paused", reasonCode: "provider_cooldown", waitSeconds: 60 },
  ],
  [
    "a rate limit of one day, the most an adapter reports, pauses with a cooldown",
    sent({ errorClass: "rate_limited", retryAfterMs: 86_400_000 }),
    {},
    { row: 21, to: "paused", reasonCode: "provider_cooldown", waitSeconds: 86_400 },
  ],
  [
    "an edit that succeeds is applied on the id it acted on",
    { ok: true, effect: "confirmed", externalId: "other-id" },
    { kind: "edit", targetExternalId: "p-1" },
    {
      row: 17,
      to: "published",
      evidence: {
        kind: "edit_applied",
        level: "receipt",
        outcome_kind: null,
        refs: { source: "adapter", external_id: "p-1" },
      },
    },
  ],
  [
    "a delete the adapter confirmed gone with no id is removed on the id it acted on",
    { ok: true, effect: "none" },
    { kind: "delete", targetExternalId: "p-1" },
    {
      row: 17,
      to: "published",
      evidence: {
        kind: "removed",
        level: "receipt",
        outcome_kind: null,
        refs: { source: "adapter", external_id: "p-1" },
      },
    },
  ],
  [
    "a delete that succeeds with no id to act on is an unknown outcome",
    { ok: true, effect: "confirmed" },
    { kind: "delete" },
    { row: 22, to: "unknown_external_state", checkInSeconds: 60, horizonDays: 30 },
  ],
];

// [what the poll answered, the move]
const POLLS: [string, CallResult, object][] = [
  [
    "a medium still processing waits the hinted time",
    { ok: true, effect: "none", mediaPoll: { ready: false, checkInSeconds: 45 } },
    { row: "wait", checkInSeconds: 45 },
  ],
  [
    "a rate limit waits its delay, capped",
    sent({ errorClass: "rate_limited", retryAfterMs: 2_000_000 }),
    { row: "wait", checkInSeconds: 900 },
  ],
  [
    "a medium that failed and may be sent again is sent again",
    { ok: true, effect: "none", mediaPoll: { ready: false, resend: true } },
    { row: "resend" },
  ],
];

describe("pollMove", () => {
  it.each(POLLS)("%s", (_name, result, move) => {
    expect(pollMove(result, { gapSeconds: 30, retryAfterMaxSeconds: 900 })).toEqual(move);
  });
});

describe("resultMove", () => {
  it.each(MOVES)("%s", (_name, result, facts, move) => {
    expect(resultMove(result, { ...FACTS, ...facts })).toEqual(move);
  });
});

const retried = (errorClass: string, facts: Partial<DispatchFacts>, retryAfterMs?: number) =>
  resultMove(sent({ errorClass: errorClass as CallResult["errorClass"], retryAfterMs }), {
    ...FACTS,
    ...facts,
  });

describe("the wait after a send the network did not accept", () => {
  // [the kind, the time the network named in seconds, the waits after the first, second, third and fourth refusal]
  const LADDER: [NonNullable<DispatchFacts["kind"]>, number | undefined, number[]][] = [
    ["publish", undefined, [60, 60, 300, 300]],
    ["publish", 30, [30, 60, 300, 300]],
    ["publish", 600, [600, 600, 600, 600]],
    ["edit", undefined, [60, 60, 300, 300]],
    ["delete", undefined, [60, 60, 300, 300]],
  ];
  const CASES = LADDER.flatMap(([kind, named, waits]) =>
    ["rate_limited", "retryable_before_send"].map((errorClass) => [kind, errorClass, named, waits] as const),
  );
  it.each(CASES)(
    "of a %s (%s, named %s) is the longer of that and the step",
    (kind, errorClass, named, waits) => {
      const after = waits.map((_, refusals) =>
        retried(
          errorClass,
          { kind, refusals, attemptCount: refusals + 1 },
          named === undefined ? undefined : named * 1_000,
        ),
      );
      // A publish the network refuses for its rate goes back in its place; every other wait is a retry.
      const to = kind === "publish" && errorClass === "rate_limited" ? "pending" : "retry_wait";
      expect(after).toEqual(waits.map((waitSeconds) => ({ row: 19, to, waitSeconds })));
    },
  );

  it.each([
    [0, undefined, 0.5, 66],
    [2, undefined, 0.5, 330],
    [2, undefined, 1, 360],
    [0, 600, 1, 720],
  ])("after %i refusals, named %s, adds up to 20 percent (%s)", (refusals, named, jitter, waitSeconds) => {
    const move = retried(
      "rate_limited",
      { refusals, jitter },
      named === undefined ? undefined : named * 1_000,
    );
    expect(move).toMatchObject({ waitSeconds });
  });

  // [case, the kind, refusals before, the number of this attempt, the wait of a refused grant]
  it.each<[string, NonNullable<DispatchFacts["kind"]>, number, number, number]>([
    ["a publish's first counted failure after four refusals", "publish", 4, 5, 60],
    ["a publish's second counted failure", "publish", 2, 4, 300],
    ["an edit's fifth attempt", "edit", 4, 5, 21_600],
    ["a delete's fifth attempt", "delete", 4, 5, 21_600],
  ])("%s waits its own back-off", (_name, kind, refusals, attemptCount, waitSeconds) => {
    const move = retried("auth_revoked", { kind, refusals, attemptCount, jitter: 1 });
    expect(move).toEqual({ row: 19, to: "retry_wait", waitSeconds });
  });
});

// An upload the network did not take lengthens the wait as a send does, and takes nothing from the counted tries.
describe("the wait after uploads the network did not take", () => {
  it.each([
    ["a refused send", "rate_limited", "pending", 300],
    // The third try, since an upload used none up.
    ["a refused grant", "auth_revoked", "retry_wait", 900],
  ])("after two of them, %s waits its own step", (_name, errorClass, to, waitSeconds) => {
    expect(retried(errorClass, { uploadRefusals: 2, attemptCount: 3 })).toEqual({ row: 19, to, waitSeconds });
  });
});
