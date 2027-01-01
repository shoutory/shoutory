import { ROLE_PERMISSIONS } from "@shoutory/core/authz";
import { describe, expect, it } from "vitest";
import {
  type ActionFacts,
  moveVerdict,
  type ResolutionFacts,
  resolutionsOf,
  targetActions,
} from "./actions.js";

const NOW = new Date("2026-11-28T10:00:00Z");
const base = (role: keyof typeof ROLE_PERMISSIONS, over: Partial<ActionFacts> = {}): ActionFacts => ({
  scheduleState: "draft",
  presence: "present",
  publishedAt: null,
  operation: null,
  postAuthorId: "author-1",
  principalId: "someone-else",
  permissions: new Set(ROLE_PERMISSIONS[role]),
  provider: { capabilities: ["text", "edit", "delete"], editWindowSeconds: 3600 },
  requesters: [],
  onHold: false,
  restoreHeld: false,
  person: true,
  now: NOW,
  ...over,
});
const published = (over: Partial<ActionFacts> = {}) =>
  base("editor", { scheduleState: "settled", publishedAt: new Date(NOW.getTime() - 60_000), ...over });

// [case, facts, the actions the server lists]
const CASES: [string, ActionFacts, string[]][] = [
  ["a viewer", base("viewer"), []],
  ["an approver", base("approver", { scheduleState: "scheduled" }), []],
  ["a draft", base("editor"), ["schedule", "publish_now", "duplicate"]],
  [
    "a scheduled target",
    base("editor", { scheduleState: "scheduled" }),
    ["schedule", "publish_now", "unschedule", "duplicate"],
  ],
  [
    "a target waiting for approval",
    base("editor", { scheduleState: "needs_approval" }),
    ["edit", "schedule", "unschedule", "duplicate"],
  ],
  [
    "a scheduled target the client holds",
    base("editor", { scheduleState: "scheduled", onHold: true }),
    ["release", "schedule", "unschedule", "duplicate"],
  ],
  [
    "a draft the client holds",
    base("editor", { scheduleState: "draft", onHold: true }),
    ["schedule", "duplicate"],
  ],
  ["a viewer of a held target", base("viewer", { scheduleState: "scheduled", onHold: true }), []],
  [
    "a scheduled target a restore holds",
    base("editor", { scheduleState: "scheduled", restoreHeld: true }),
    ["schedule", "unschedule", "duplicate"],
  ],
  [
    "a waiting operation to a non-author editor",
    base("editor", { scheduleState: "in_progress", operation: { state: "pending", effect: "none" } }),
    ["duplicate"],
  ],
  [
    "a waiting operation to its author",
    base("editor", {
      scheduleState: "in_progress",
      principalId: "author-1",
      operation: { state: "pending", effect: "none" },
    }),
    ["schedule", "publish_now", "cancel", "duplicate"],
  ],
  [
    "a waiting operation to an admin",
    base("admin", { scheduleState: "in_progress", operation: { state: "retry_wait", effect: "none" } }),
    ["schedule", "publish_now", "cancel", "duplicate"],
  ],
  [
    "a send waiting for its channel to be connected again",
    base("admin", { scheduleState: "held", operation: { state: "blocked_reconnect", effect: "none" } }),
    ["cancel", "duplicate"],
  ],
  [
    "an operation that may have sent",
    base("admin", { scheduleState: "in_progress", operation: { state: "pending", effect: "possible" } }),
    ["duplicate"],
  ],
  [
    "an operation that needs a person",
    base("admin", { scheduleState: "in_progress", operation: { state: "needs_human", effect: "possible" } }),
    ["resolve", "duplicate"],
  ],
  [
    "a missed operation whose channel has ended",
    base("admin", { scheduleState: "settled", operation: { state: "missed", effect: "none" } }),
    ["resolve", "duplicate"],
  ],
  [
    "a missed deletion, which has nothing left to choose",
    base("admin", {
      scheduleState: "settled",
      operation: { state: "missed", effect: "none", kind: "delete" },
    }),
    ["duplicate"],
  ],
  [
    "a missed operation whose channel now waits for approval",
    base("admin", { scheduleState: "needs_approval", operation: { state: "missed", effect: "none" } }),
    ["edit", "schedule", "unschedule", "duplicate"],
  ],
  ["a published target", published(), ["edit", "delete", "duplicate"]],
  [
    "a published target after the edit window",
    published({ publishedAt: new Date(NOW.getTime() - 7_200_000) }),
    ["delete", "duplicate"],
  ],
  [
    "a published target after both windows",
    published({
      publishedAt: new Date(NOW.getTime() - 7_200_000),
      provider: {
        capabilities: ["text", "edit", "delete"],
        editWindowSeconds: 3600,
        deleteWindowSeconds: 3600,
      },
    }),
    ["duplicate"],
  ],
  [
    "a published target after the edit window and inside the delete window",
    published({
      publishedAt: new Date(NOW.getTime() - 7_200_000),
      provider: {
        capabilities: ["text", "edit", "delete"],
        editWindowSeconds: 3600,
        deleteWindowSeconds: 86_400,
      },
    }),
    ["delete", "duplicate"],
  ],
  [
    "a published target of a provider that cannot edit",
    published({ provider: { capabilities: ["text", "delete"] } }),
    ["delete", "duplicate"],
  ],
  [
    "a published target with an edit in flight",
    published({ operation: { state: "pending", effect: "none" } }),
    ["duplicate"],
  ],
  ["a published target being removed", published({ presence: "removal_pending" }), ["duplicate"]],
  [
    "a waiting target to an editor who did not ask for the request",
    base("editor", { scheduleState: "needs_approval", requesters: ["someone-who-asked"] }),
    ["edit", "schedule", "duplicate"],
  ],
  [
    "a scheduled target of a post whose other target another member's request holds",
    base("editor", { scheduleState: "scheduled", requesters: ["someone-who-asked"] }),
    ["schedule", "publish_now", "duplicate"],
  ],
  [
    "a waiting target to the editor who asked",
    base("editor", { scheduleState: "needs_approval", requesters: ["someone-else"] }),
    ["edit", "schedule", "unschedule", "duplicate"],
  ],
  [
    "a waiting target to an admin who did not ask",
    base("admin", { scheduleState: "needs_approval", requesters: ["someone-who-asked"] }),
    ["edit", "schedule", "unschedule", "duplicate"],
  ],
  [
    "a waiting target to the editor when two members asked",
    base("editor", { scheduleState: "needs_approval", requesters: ["someone-else", "someone-who-asked"] }),
    ["edit", "schedule", "duplicate"],
  ],
];

describe("a post the network never gave an id", () => {
  // A person's word that it went out carries no id, so neither can be sent to the network.
  it.each([
    [true, ["edit", "delete"]],
    [false, []],
  ] as const)("with an id %s offers %j of edit and delete", (hasRemoteId, offered) => {
    const actions = targetActions(published({ hasRemoteId }));
    expect(actions.filter((one) => one === "edit" || one === "delete")).toEqual(offered);
  });
});

describe("targetActions", () => {
  it.each(CASES)("%s", (_name, facts, expected) => {
    expect(targetActions(facts)).toEqual(expected);
  });
});

const op = (state: string, over: Partial<ResolutionFacts> = {}): ResolutionFacts => ({
  state,
  kind: "publish",
  reason_code: null,
  effect: "possible",
  part_index: 0,
  schedule_state: "settled",
  ...over,
});
const STEPPED = (kind: string) => ({ kind, step_up: true });
const PLAIN = (kind: string) => ({ kind, step_up: false });

const PAST_DUE = { reason_code: "past_due_after_reconnect", effect: "none" };

// [case, the operation, whether the person may act on it, what the server lists]
const RESOLUTIONS: [string, ResolutionFacts, boolean, { kind: string; step_up: boolean }[]][] = [
  [
    "a past-due root publish",
    op("needs_human", PAST_DUE),
    true,
    [PLAIN("publish_late"), PLAIN("reschedule"), PLAIN("drop")],
  ],
  ["a past-due edit", op("needs_human", { ...PAST_DUE, kind: "edit" }), true, [PLAIN("drop")]],
  ["a past-due delete", op("needs_human", { ...PAST_DUE, kind: "delete" }), true, [PLAIN("drop")]],
  [
    "a missed second part of a thread",
    op("missed", { effect: "none", part_index: 1 }),
    true,
    [PLAIN("publish_late"), PLAIN("drop")],
  ],
  [
    "an unclear publish",
    op("needs_human"),
    true,
    [STEPPED("attest_published"), STEPPED("attest_not_executed"), STEPPED("supersede"), PLAIN("dismiss")],
  ],
  ["an unclear publish to someone who may not act", op("needs_human"), false, []],
  [
    "a past-due operation after a reconnect",
    op("needs_human", { reason_code: "past_due_after_reconnect", effect: "none" }),
    true,
    [PLAIN("publish_late"), PLAIN("reschedule"), PLAIN("drop")],
  ],
  [
    "a past-due operation that may have sent",
    op("needs_human", { reason_code: "past_due_after_reconnect", effect: "possible" }),
    true,
    [],
  ],
  [
    "a missed operation",
    op("missed", { effect: "none" }),
    true,
    [PLAIN("publish_late"), PLAIN("reschedule")],
  ],
  [
    "a missed operation whose channel was planned again",
    op("missed", { effect: "none", schedule_state: "needs_approval" }),
    true,
    [],
  ],
  [
    "an unclear delete",
    op("needs_human", { kind: "delete" }),
    true,
    [STEPPED("confirm_removed"), STEPPED("attest_not_executed"), PLAIN("dismiss")],
  ],
  ["an unverified publish", op("unverified"), true, [STEPPED("attest_published"), STEPPED("supersede")]],
  ["an unverified delete", op("unverified", { kind: "delete" }), true, []],
  ["a pending operation", op("pending", { effect: "none" }), true, []],
  [
    "a publish a restore handed over",
    op("needs_human", { reason_code: "restored" }),
    true,
    [
      STEPPED("attest_published"),
      STEPPED("attest_not_executed"),
      STEPPED("supersede"),
      PLAIN("reschedule"),
      PLAIN("drop"),
      PLAIN("dismiss"),
    ],
  ],
  [
    "a second part of a thread a restore handed over",
    op("needs_human", { reason_code: "restored", part_index: 1 }),
    true,
    [
      STEPPED("attest_published"),
      STEPPED("attest_not_executed"),
      STEPPED("supersede"),
      PLAIN("drop"),
      PLAIN("dismiss"),
    ],
  ],
];

describe("resolutionsOf", () => {
  it.each(RESOLUTIONS)("%s", (_name, facts, mayAct, expected) => {
    expect(resolutionsOf(facts, mayAct)).toEqual(expected);
  });
});

// The state table of a move, from the facts of the root publish operation: [case, facts, allowed, reason].
const own = { principalId: "author-1" };
const moving = (state: string, effect: string, over: Partial<ActionFacts> = {}): ActionFacts =>
  base("editor", { scheduleState: "in_progress", operation: { state, effect }, ...over });
const MOVES: [string, ActionFacts, boolean, string | null][] = [
  ["a viewer", base("viewer", { scheduleState: "scheduled" }), false, null],
  ["a scheduled target before admission", base("editor", { scheduleState: "scheduled" }), true, null],
  ["a pending operation to its author", moving("pending", "none", own), true, null],
  [
    "a pending operation to an owner who is not the author",
    base("owner", { scheduleState: "in_progress", operation: { state: "pending", effect: "none" } }),
    true,
    null,
  ],
  ["a pending operation to a non-author editor", moving("pending", "none"), false, null],
  ["a retry_wait operation to its author", moving("retry_wait", "none", own), true, null],
  [
    "a needs_human operation with effect none to its author",
    moving("needs_human", "none", { ...own, scheduleState: "held" }),
    true,
    null,
  ],
  [
    "a needs_human operation with effect possible",
    moving("needs_human", "possible", { ...own, scheduleState: "held" }),
    false,
    "post_in_flight",
  ],
  ["a missed card to its author", moving("missed", "none", { ...own, scheduleState: "settled" }), true, null],
  [
    "a missed card to a non-author editor",
    moving("missed", "none", { scheduleState: "settled" }),
    false,
    null,
  ],
  ["a claimed operation", moving("claimed", "none", own), false, "post_in_flight"],
  ["a dispatching operation", moving("dispatching", "possible", own), false, "post_in_flight"],
  ["an unknown outcome", moving("unknown_external_state", "possible", own), false, "post_unknown_state"],
  [
    "an unverified operation",
    moving("unverified", "possible", { ...own, scheduleState: "held" }),
    false,
    "post_unknown_state",
  ],
  [
    "a published target",
    published({ operation: { state: "published", effect: "confirmed" } }),
    false,
    "post_published",
  ],
  ["a failed operation", moving("failed", "none", { ...own, scheduleState: "settled" }), false, null],
  ["a cancelled operation", moving("cancelled", "none", { ...own, scheduleState: "draft" }), false, null],
  [
    "a scheduled target the client holds",
    base("editor", { scheduleState: "scheduled", onHold: true }),
    false,
    "held_by_client",
  ],
  [
    "a target a restore holds, over a client's hold",
    base("editor", { scheduleState: "scheduled", onHold: true, restoreHeld: true }),
    false,
    "held_by_restore",
  ],
];

describe("moveVerdict", () => {
  it.each(MOVES)("%s", (_name, facts, allowed, reason) => {
    expect(moveVerdict(facts)).toEqual({ allowed, reason });
  });
});
