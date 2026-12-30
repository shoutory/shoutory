import type { ErrorCode } from "@shoutory/core/errors";
import { isReasonCode, type ReasonCode } from "@shoutory/core/reasons/catalog";
import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import { Refusal, type RefusalDetails } from "../errors/refusal.js";

// The definers' own refusals, answered after the transaction has rolled back.
const DEFINER_STATES: Readonly<Record<string, ErrorCode>> = {
  "42501": "not_found",
  "22023": "validation_failed",
  "54000": "limit_reached",
  "53400": "limit_reached",
  SH403: "forbidden",
  SH409: "conflict",
  SH410: "invitation_unusable",
  SH422: "unprocessable_content",
  SH429: "too_many_requests",
};

// What a definer raises for a person: its name, then a reason of the catalogue. Any other text is never sent on.
const CODED = /^[a-z][a-z0-9_]*: ([a-z][a-z0-9_]*)$/;
const reasonIn = (message: string): ReasonCode | undefined => {
  const said = CODED.exec(message)?.[1];
  return isReasonCode(said) ? said : undefined;
};

// These two states carry no reason for a client. The database raises both itself too (a revoked grant, a row-security
// refusal), never in the form of a definer's message.
const UNEXPLAINED: ReadonlySet<string> = new Set(["42501", "22023"]);
const OURS = /^[a-z][a-z0-9_]*(?:: | refuses )/;

// `invitation_accept` puts "expires <timestamptz>; invited by <name>" in DETAIL. Only the timestamp is read, by
// this strict pattern; the name is never read, and a DETAIL that does not match gives the reason alone.
const EXPIRY =
  /^expires (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.\d{1,6})?([+-]\d{2})(?::(\d{2}))?; invited by /s;

function expiryOf(detail: unknown): string | undefined {
  const found = typeof detail === "string" ? EXPIRY.exec(detail) : null;
  if (!found) return undefined;
  const [, day, time, hours, minutes] = found;
  const at = new Date(`${day}T${time}${hours}:${minutes ?? "00"}`);
  return Number.isNaN(at.getTime()) ? undefined : at.toISOString();
}

// A versioned save puts "current_version N" in DETAIL so a stale writer learns the version to reload.
const VERSIONED_SAVE = /^(?:workspace_notes_save|brand_kit_save):/;
function currentVersionOf(detail: unknown): number | undefined {
  const found = typeof detail === "string" ? /^current_version (\d{1,9})$/.exec(detail) : null;
  return found ? Number(found[1]) : undefined;
}

// What a person may do next after a post write is refused, by the reason: the copy to a draft is always one.
const NEXT_ACTIONS: Partial<Record<ReasonCode, readonly string[]>> = {
  post_in_flight: ["duplicate"],
  post_unknown_state: ["duplicate"],
  post_not_scheduled: ["duplicate"],
  use_edit: ["edit", "duplicate"],
  variant_has_history: ["duplicate"],
  post_archived: ["duplicate"],
  not_editable_after_publish: ["duplicate"],
  channel_still_scheduled: ["unschedule", "duplicate"],
};

// `post_edit` puts the names of what the edit would not send in DETAIL, as a JSON list.
const fieldsOf = (reason: ReasonCode, detail: unknown) =>
  reason === "not_editable_after_publish" && typeof detail === "string"
    ? { fields: z.array(z.string()).parse(JSON.parse(detail)) }
    : {};

// `grant_workspace_consent` puts the workspaces that bar deleting in DETAIL, so the page can name them.
function barredWorkspacesOf(message: string, detail: unknown): RefusalDetails | undefined {
  if (message !== "grant_workspace_consent: delete_needs_admin" || typeof detail !== "string")
    return undefined;
  return { workspaces: detail.split(",") };
}

// One confirmation lifts a restore's hold and a client's, so a caller is told of both.
const clientHeldOf = (reason: ReasonCode, detail: unknown) =>
  reason === "held_by_restore" && detail === "held_by_client" ? { client_held: true } : {};

function detailsOf(state: string, message: string, detail: unknown): RefusalDetails | undefined {
  const reason = UNEXPLAINED.has(state) ? undefined : reasonIn(message);
  if (reason === undefined) return undefined;
  const expires = state === "SH410" && reason === "expired" ? expiryOf(detail) : undefined;
  const actions = NEXT_ACTIONS[reason];
  const current = VERSIONED_SAVE.test(message) ? currentVersionOf(detail) : undefined;
  return {
    reason,
    ...clientHeldOf(reason, detail),
    ...fieldsOf(reason, detail),
    ...(current === undefined ? {} : { current_version: current }),
    ...(expires === undefined ? {} : { expires_at: expires }),
    ...(actions === undefined ? {} : { actions }),
  };
}

// A creation definer's SH429 puts "retry after N seconds" in DETAIL; anything else gives the default Retry-After.
const RETRY_AFTER = /^retry after (\d{1,9}) seconds$/;
const retryAfterOf = (state: string, detail: unknown): number | undefined => {
  const found = state === "SH429" && typeof detail === "string" ? RETRY_AFTER.exec(detail) : null;
  return found ? Number(found[1]) : undefined;
};

export function definerRefusal(error: unknown): Refusal | undefined {
  const { code: state, message, detail } = error as { code?: unknown; message?: unknown; detail?: unknown };
  if (typeof state !== "string" || typeof message !== "string") return undefined;
  const code = Object.hasOwn(DEFINER_STATES, state) ? DEFINER_STATES[state] : undefined;
  const known = UNEXPLAINED.has(state) ? OURS.test(message) : reasonIn(message) !== undefined;
  if (!code || !known) return undefined;
  const details = barredWorkspacesOf(message, detail) ?? detailsOf(state, message, detail);
  const retryAfterSeconds = retryAfterOf(state, detail);
  return new Refusal(code, `definer refused: ${state}`, {
    cause: error,
    ...(details ? { details } : {}),
    ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
  });
}

// A write's own database refusals, answered after the transaction has rolled back: a check the document check missed
// (it carries the failing row, which a 500 would log), a duplicate and a channel or medium removed meanwhile.
function databaseRefusal(error: unknown): Refusal | undefined {
  const { code, table, message } = error as { code?: unknown; table?: unknown; message?: unknown };
  // One live key of an owner, a provider and a server: the index is the rule, two saves at once included.
  if (code === "23505" && table === "ai_credentials")
    return new Refusal("conflict", "a live key is already saved for this provider", { cause: error });
  const ours =
    (typeof table === "string" && table.startsWith("post_")) ||
    (typeof message === "string" && message.startsWith("post:"));
  if (!ours) return undefined;
  const refuse = (kind: "unprocessable_content" | "conflict", reason: ReasonCode) =>
    new Refusal(kind, `post write refused: ${reason}`, { cause: error, details: { reason } });
  if (code === "23514") return refuse("unprocessable_content", "content_bound");
  if (code === "23505") return refuse("conflict", "duplicate_variant");
  return code === "23503" ? refuse("conflict", "reference_removed") : undefined;
}

// The one way a route calls a definer: its refusals, and the database refusals a post write can meet, answer as they do
// for every post write.
export async function callDefinerRows<Row extends Record<string, unknown>>(
  tx: TenantTx,
  sql: string,
  params: unknown[],
): Promise<Row[]> {
  try {
    return (await tx.query(sql, params)).rows as Row[];
  } catch (error) {
    throw definerRefusal(error) ?? databaseRefusal(error) ?? error;
  }
}

export async function callDefiner<Row extends Record<string, unknown> = Record<string, string>>(
  tx: TenantTx,
  sql: string,
  params: unknown[],
): Promise<Row> {
  return (await callDefinerRows<Row>(tx, sql, params))[0] ?? ({} as Row);
}

// The first statement of a member's transaction that makes a lasting way in: the person is held, and the session that
// asks has to still stand, so a request that was under way when the account was taken over makes nothing.
export async function holdSession(tx: TenantTx, sessionId: string): Promise<void> {
  const { held } = await callDefiner<{ held: boolean }>(tx, "SELECT app.session_hold($1) AS held", [
    sessionId,
  ]);
  if (!held) throw new Refusal("unauthenticated", "the session has ended");
}
