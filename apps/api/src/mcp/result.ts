import type { CallToolResult } from "@modelcontextprotocol/server";
import type { RouteAnswer } from "../routes/define-route.js";

const ERROR_CODES = [
  "validation_failed",
  "workspace_required",
  "confirmation_not_supported",
  "not_found",
  "forbidden",
  "unauthenticated",
  "conflict",
  "stale_version",
  "unprocessable",
  "rate_limited",
  "unavailable",
  "unknown_label",
  "unknown_campaign",
  "no_queue_slots",
  "agent_policy_required",
  "agent_kind_not_allowed",
  "too_large",
  "unknown_channel",
  "still_running",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

// The outcome a write answer states, one closed set for every tool.
export const OUTCOMES = [
  "drafted",
  "scheduled",
  "waiting_for_approval",
  "published",
  "removed",
  "unknown",
  "needs_a_person",
  "refused",
] as const;
export type Outcome = (typeof OUTCOMES)[number];

/** A tool's refusal: the closed code, a plain message, and what to do next. */
export class ToolFailure extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly nextStep: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "ToolFailure";
  }
}

export const MAX_TEXT = 40_000;

/** structuredContent and one text block of the same JSON. */
export function ok(data: Record<string, unknown>): CallToolResult {
  const text = JSON.stringify(data);
  if (text.length > MAX_TEXT) {
    return failure(
      new ToolFailure("too_large", "The answer is longer than a tool result may be.", "Ask for fewer items."),
    );
  }
  return { content: [{ type: "text", text }], structuredContent: data };
}

// No structuredContent: some clients hold it against the tool's shape even on an error.
export function failure(error: ToolFailure): CallToolResult {
  const data = {
    error: {
      code: error.code,
      message: error.message,
      next_step: error.nextStep,
      ...(error.retryAfterSeconds === undefined ? {} : { retry_after_seconds: error.retryAfterSeconds }),
    },
  };
  return { isError: true, content: [{ type: "text", text: JSON.stringify(data) }] };
}

export const UNNAMED_NEXT = "Check the id, or list what this connection can see first.";

export const WORKSPACE_NEXT =
  "Ask which workspace to use. list_channels needs one too; the person's workspace ids are in their Shoutory URLs.";

/** `next` names the tool that lists what the id may be, where the caller knows it. */
export const notFound = (next: string = UNNAMED_NEXT) =>
  new ToolFailure("not_found", "Nothing with that id is visible to this connection.", next);

const NEXT: Readonly<Record<string, string>> = {
  validation_failed: "Fix the input as the message says and call again.",
  forbidden: "Ask a workspace admin for a role or a key that allows this.",
  conflict: "Read the post's current state with get_post_status, then decide.",
  stale_version: "Read the post again with get_post_status and use its current version_id.",
  unprocessable: "Change the content or the time as the message says.",
  unavailable: "Wait a little and call again.",
};

// Reasons of a route that are codes of their own here, each with its message and next step.
const OWN_CODE = ["agent_policy_required", "agent_kind_not_allowed", "unknown_channel"] as const;
const POLICY_NEXT = "Ask a workspace admin to change the agent policy of this connection.";
const SAID: Readonly<Record<(typeof OWN_CODE)[number], readonly [message: string, next: string]>> = {
  agent_policy_required: ["This connection has no agent policy in the workspace.", POLICY_NEXT],
  agent_kind_not_allowed: ["This connection's agent policy does not allow that kind of action.", POLICY_NEXT],
  unknown_channel: [
    "A channel id is not a channel of this workspace; list_channels gives the ids.",
    "Get the channel ids with list_channels.",
  ],
};

const CODE_OF: Readonly<Record<number, ErrorCode>> = {
  400: "validation_failed",
  403: "forbidden",
  404: "not_found",
  409: "conflict",
  412: "stale_version",
  422: "unprocessable",
  428: "stale_version",
};

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

/** What a route answered, as the tool failure it is, or nothing when the route succeeded. */
export function failureOf(answer: RouteAnswer): ToolFailure | undefined {
  if (answer.status < 400) return undefined;
  if (answer.status === 429) {
    const wait = Number(answer.headers.get("retry-after"));
    return new ToolFailure(
      "rate_limited",
      "This connection has used its allowance for now.",
      "Wait the number of seconds given and call again.",
      Number.isFinite(wait) && wait >= 1 ? Math.ceil(wait) : 5,
    );
  }
  const error = asRecord(asRecord(answer.body).error);
  const details = asRecord(error.details);
  const reason = typeof details.reason === "string" ? details.reason : undefined;
  const own = OWN_CODE.find((code) => code === reason);
  if (own !== undefined) return new ToolFailure(own, ...SAID[own]);
  const code = CODE_OF[answer.status] ?? "unavailable";
  if (code === "not_found") return notFound();
  const said = typeof error.message === "string" ? error.message : "The request was refused.";
  return new ToolFailure(
    code,
    reason === undefined ? said : `${said} (${reason})`,
    NEXT[code] ?? NEXT.unavailable ?? "",
  );
}

/** The `data` of a route's answer; a refusal throws as a tool failure. */
export function dataOf(answer: RouteAnswer): Record<string, unknown> {
  const failed = failureOf(answer);
  if (failed) throw failed;
  return asRecord(asRecord(answer.body).data);
}

/** The rows and the next cursor of a route's list answer; a refusal throws as a tool failure. */
export function pageOf(answer: RouteAnswer): { rows: Record<string, unknown>[]; next: string | null } {
  const failed = failureOf(answer);
  if (failed) throw failed;
  const body = asRecord(answer.body);
  const rows = Array.isArray(body.data) ? body.data.map(asRecord) : [];
  const next = asRecord(body.meta).next_cursor;
  return { rows, next: typeof next === "string" ? next : null };
}

export { asRecord };
