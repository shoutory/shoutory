import type { CallToolResult } from "@modelcontextprotocol/server";
import { entryOfReason, isReasonCode, type ReasonCode } from "@shoutory/core/reasons/catalog";
import { TEXTS } from "@shoutory/core/reasons/en";
import type { RouteAnswer } from "../http/define-route.js";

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

/** The catalogue's words for a code, with the step for an agent where it has one. */
export function wordsOf(code: ReasonCode): { message: string; nextStep: string } {
  const { message, next_step, agent_next_step } = TEXTS[code];
  return { message, nextStep: agent_next_step ?? next_step };
}

/** A tool's refusal in the catalogue's words for one code. */
export function said(closed: ErrorCode, code: ReasonCode, retryAfterSeconds?: number): ToolFailure {
  const { message, nextStep } = wordsOf(code);
  return new ToolFailure(closed, message, nextStep, retryAfterSeconds);
}

// Reasons of a route that are codes of their own here.
const OWN_CODE = ["agent_policy_required", "agent_kind_not_allowed", "unknown_channel"] as const;

/** A route's refusal: the reason's words where it names one, else the words of its own code. */
export function refusedAs(
  closed: ErrorCode,
  code: string | undefined,
  reason: string | undefined,
  retryAfterSeconds?: number,
): ToolFailure {
  const own = OWN_CODE.find((known) => known === reason);
  if (own !== undefined) return said(own, own, retryAfterSeconds);
  const entry = entryOfReason(reason) ?? (isReasonCode(code) ? code : "internal_error");
  const { message, nextStep } = wordsOf(entry);
  const named = reason === undefined ? message : `${message} (${reason})`;
  return new ToolFailure(closed, named, nextStep, retryAfterSeconds);
}

export const MAX_TEXT = 40_000;

/** structuredContent and one text block of the same JSON. */
export function ok(data: Record<string, unknown>): CallToolResult {
  const text = JSON.stringify(data);
  if (text.length > MAX_TEXT) return failure(said("too_large", "too_large"));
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

export const UNNAMED_NEXT = wordsOf("not_found").nextStep;

/** `next` names the tool that lists what the id may be, where the caller knows it. */
export const notFound = (next: string = UNNAMED_NEXT) =>
  new ToolFailure("not_found", wordsOf("not_found").message, next);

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
  const error = asRecord(asRecord(answer.body).error);
  const details = asRecord(error.details);
  const reason = typeof details.reason === "string" ? details.reason : undefined;
  const routeCode = typeof error.code === "string" ? error.code : undefined;
  if (answer.status === 429) {
    const wait = Number(answer.headers.get("retry-after"));
    const seconds = Number.isFinite(wait) && wait >= 1 ? Math.ceil(wait) : 5;
    return refusedAs("rate_limited", "too_many_requests", reason, seconds);
  }
  const code = CODE_OF[answer.status] ?? "unavailable";
  if (code === "not_found") return notFound();
  return refusedAs(code, routeCode, reason);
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
