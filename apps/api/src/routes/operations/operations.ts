import { nextValidLocal, resolveLocal } from "@shoutory/core/time";
import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute, EDIT } from "../define-route.js";
import { definerRefusal } from "../definer-refusal.js";
import { requireIdempotencyKey } from "../idempotency-key.js";
import { type ResolutionFacts, resolutionsOf, STEP_UP_KINDS } from "../posts/actions.js";

// The definer `resolve_operation` is the authority on rank and on the post's author; the workspace access
// only narrows the transaction, which lets the audit row be written with the resolution in the same transaction.

const uuid = z.uuid().transform((id) => id.toLowerCase());
const params = z.strictObject({ workspace_id: uuid, operation_id: uuid });

const SESSION_KINDS = ["publish_late", "reschedule", "drop", "dismiss"] as const;
const NEEDS_ACK: readonly string[] = ["attest_not_executed", "supersede"];

// Text the database can keep: no NUL (a text column refuses it) and no half of a character (it cannot be stored as UTF-8).
const plain = (max: number) =>
  z
    .string()
    .max(max)
    .refine((text) => !text.includes("\0") && text.isWellFormed(), "the text is not readable");

const detail = {
  ack_text: plain(2000).min(1).optional(),
  note: plain(2000).optional(),
  // Text the person saw, stored with the evidence and never fetched: an https link with no spaces, not a URL field of
  // the egress list.
  permalink: plain(2048)
    .regex(/^https:\/\/\S+$/, "an https link")
    .refine((link) => URL.canParse(link), "a link that parses")
    .optional(),
  absence_evidence_id: z.uuid().optional(),
  // Only a reschedule takes a new local time; a fold in it needs the person's choice.
  local_due: z.string().max(32).optional(),
  fold: z.enum(["earlier", "later"]).optional(),
  // A choice that would send a covered post again ends its approval; the person says they know.
  confirm_approval_reset: z.boolean().optional(),
};
const bodyOf = <K extends readonly [string, ...string[]]>(kinds: K) =>
  z
    .strictObject({ kind: z.enum(kinds), ...detail })
    .refine((body) => !NEEDS_ACK.includes(body.kind) || body.ack_text !== undefined, {
      message: "this kind needs ack_text",
      path: ["ack_text"],
    });

type IpHmac = (address: string) => Buffer;

// The resolution row names the absence evidence by a foreign key; an id no evidence of the workspace has fails it, which is
// the caller's bad input. Matched by the constraint's own name: any other 23503 stays a defect.
const ABSENCE_FK = "operation_resolutions_workspace_id_absence_evidence_id_fkey";
function unknownEvidence(error: unknown): Refusal | undefined {
  const { code, constraint } = error as { code?: unknown; constraint?: unknown };
  return code === "23503" && constraint === ABSENCE_FK
    ? new Refusal("validation_failed", "the absence evidence id is not known", { cause: error })
    : undefined;
}

const OPERATION = `SELECT o.state, o.kind, o.reason_code, o.effect, o.part_index, v.schedule_state
  FROM app.operations AS o
  JOIN app.post_variants AS v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
  WHERE o.workspace_id = $1 AND o.id = $2`;

// What the screen says next: a resolution can hand the channel back to its approvers instead of sending.
async function awaitingApproval(tx: TenantTx, workspaceId: string, operationId: string): Promise<boolean> {
  const { rows } = await tx.query<ResolutionFacts>(OPERATION, [workspaceId, operationId]);
  return rows[0]?.schedule_state === "needs_approval";
}

// Another publish of the part holds proof of its post, so replacing this one made nothing.
const PART_OUT = `SELECT 1 FROM app.operations AS mine
  JOIN app.operations AS o ON o.workspace_id = mine.workspace_id AND o.variant_id = mine.variant_id
    AND o.part_index = mine.part_index AND o.kind = 'publish' AND o.id <> mine.id
  JOIN app.operation_evidence AS e ON e.workspace_id = o.workspace_id AND e.operation_id = o.id
    AND e.kind IN ('accepted', 'verified', 'observed') AND e.outcome_kind IN ('post', 'draft_delivered')
  WHERE mine.workspace_id = $1 AND mine.id = $2 LIMIT 1`;

async function alreadyOut(
  tx: TenantTx,
  workspaceId: string,
  operationId: string,
  kind: string,
  made: string | null,
): Promise<{ already_published?: true }> {
  if (kind !== "supersede" || made !== null) return {};
  const { rows } = await tx.query(PART_OUT, [workspaceId, operationId]);
  return rows.length === 0 ? {} : { already_published: true };
}

// The route answers only what the screen offers for the operation. A drop or a reschedule that names absence evidence
// is the definer's to judge, since the screen offers none.
async function requireOffered(
  tx: TenantTx,
  workspaceId: string,
  operationId: string,
  body: { kind: string; absence_evidence_id?: string | undefined },
): Promise<void> {
  const { rows } = await tx.query<ResolutionFacts>(OPERATION, [workspaceId, operationId]);
  const operation = rows[0];
  if (operation === undefined) throw new Refusal("not_found", "operation row not visible");
  if (body.absence_evidence_id !== undefined && ["drop", "reschedule"].includes(body.kind)) return;
  if (!resolutionsOf(operation, true).some((offered) => offered.kind === body.kind)) {
    throw new Refusal("conflict", `${body.kind} is not offered for this operation`);
  }
}

const refusedTime = (reason: string, more: Record<string, string> = {}) =>
  new Refusal("unprocessable_content", `reschedule refused: ${reason}`, { details: { reason, ...more } });

export async function zoneOf(tx: TenantTx, workspaceId: string): Promise<string> {
  const { rows } = await tx.query<{ default_tz: string }>(
    "SELECT default_tz FROM app.workspaces WHERE id = $1",
    [workspaceId],
  );
  return rows[0]?.default_tz ?? "UTC";
}

export async function isPast(tx: TenantTx, instant: string): Promise<boolean> {
  const { rows } = await tx.query<{ past: boolean }>("SELECT $1::timestamptz <= clock_timestamp() AS past", [
    instant,
  ]);
  return rows[0]?.past === true;
}

// A wall time and a zone give the instant; the zone is the one named or else the workspace's, and the database refuses
// an instant that is not ahead. `chosen` is the side of a fold the person picked, kept only when the time is a fold.
export async function workspaceDue(
  tx: TenantTx,
  workspaceId: string,
  localDue: string,
  fold: "earlier" | "later" | undefined,
  named?: string,
  // A caller that maps many times in one request reads the workspace zone once and passes it here.
  workspaceZone?: string,
): Promise<{ local_due: string; due_tz: string; due_at: string; chosen: "earlier" | "later" | null }> {
  const zone = named ?? workspaceZone ?? (await zoneOf(tx, workspaceId));
  const resolved = resolveLocal(localDue, zone, { user: fold ?? null });
  if (!resolved.ok) {
    const next = resolved.code === "local_time_nonexistent" ? nextValidLocal(localDue, zone) : null;
    throw refusedTime(resolved.code, next === null ? {} : { next_valid_local: next });
  }
  const folded = resolved.resolution === "fold_earlier" || resolved.resolution === "fold_later";
  return {
    local_due: localDue,
    due_tz: zone,
    due_at: resolved.instant,
    chosen: folded ? (fold ?? null) : null,
  };
}

async function newTime(
  tx: TenantTx,
  workspaceId: string,
  kind: string,
  localDue: string | undefined,
  fold: "earlier" | "later" | undefined,
): Promise<Record<string, string>> {
  if (kind !== "reschedule") {
    if (localDue !== undefined || fold !== undefined) throw refusedTime("local_due_not_allowed");
    return {};
  }
  if (localDue === undefined) throw refusedTime("local_due_required");
  const { chosen, ...due } = await workspaceDue(tx, workspaceId, localDue, fold);
  return chosen === null ? due : { ...due, due_disambiguation: chosen };
}

function registerResolve<K extends readonly [string, ...string[]]>(
  app: App,
  ipHmac: IpHmac,
  route: { path: string; policy: "session" | "step_up"; kinds: K },
): void {
  defineRoute(app, {
    method: "post",
    path: route.path,
    policy: route.policy,
    access: EDIT,
    params,
    body: bodyOf(route.kinds),
    handler: async ({ c, tx, scope, params: ids, body, clientAddress }) => {
      const { kind, local_due: localDue, fold, ...rest } = body;
      if (kind === "reschedule") requireIdempotencyKey(c);
      await requireOffered(tx, scope.workspaceId, ids.operation_id, body);
      const args = { ...rest, ...(await newTime(tx, scope.workspaceId, kind, localDue, fold)) };
      try {
        const done = await tx.query("SELECT * FROM app.resolve_operation($1, $2, $3, $4::jsonb)", [
          scope.workspaceId,
          ids.operation_id,
          kind,
          JSON.stringify(args),
        ]);
        const made: string | null = done.rows[0]?.new_operation_id ?? null;
        // Ids only: the text of the person never reaches the audit log.
        await tx.query("SELECT app.audit_insert('operation.resolved', 'operation', $1, $2, $3, $4::jsonb)", [
          ids.operation_id,
          c.get("requestId"),
          ipHmac(clientAddress),
          JSON.stringify({ kind, new_operation_id: made }),
        ]);
        const waiting = await awaitingApproval(tx, scope.workspaceId, ids.operation_id);
        return {
          operation_id: ids.operation_id,
          kind,
          new_operation_id: made,
          awaiting_approval: waiting,
          ...(await alreadyOut(tx, scope.workspaceId, ids.operation_id, kind, made)),
        };
      } catch (error) {
        throw definerRefusal(error) ?? unknownEvidence(error) ?? error;
      }
    },
  });
}

const BASE = "/api/v1/workspaces/{workspace_id}/operations/{operation_id}/resolutions";

// Cancel while no effect has been sent. The definer holds the rule: the Owner, an Admin or the author of the post.
function registerCancel(app: App, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "post",
    path: "/api/v1/workspaces/{workspace_id}/operations/{operation_id}/cancel",
    policy: "session",
    access: EDIT,
    params,
    body: z.strictObject({}),
    handler: async ({ c, tx, scope, params: ids, clientAddress }) => {
      requireIdempotencyKey(c);
      try {
        await tx.query("SELECT app.operation_cancel($1, $2)", [scope.workspaceId, ids.operation_id]);
      } catch (error) {
        throw definerRefusal(error) ?? error;
      }
      await tx.query("SELECT app.audit_insert('operation.cancelled', 'operation', $1, $2, $3, '{}'::jsonb)", [
        ids.operation_id,
        c.get("requestId"),
        ipHmac(clientAddress),
      ]);
      return { operation_id: ids.operation_id, state: "cancelled" };
    },
  });
}

export function registerOperations(app: App, ipHmac: IpHmac): void {
  registerCancel(app, ipHmac);
  registerResolve(app, ipHmac, { path: BASE, policy: "session", kinds: SESSION_KINDS });
  registerResolve(app, ipHmac, { path: `${BASE}/confirmed`, policy: "step_up", kinds: STEP_UP_KINDS });
}
