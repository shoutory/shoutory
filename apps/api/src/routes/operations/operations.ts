import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import type { ChannelProvider } from "../../channels/credentials.js";
import { nameNowOffset } from "../../context/named-offsets.js";
import { refusedTime, workspaceDue } from "../../context/workspace-time.js";
import { definerRefusal } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute, EDIT } from "../../http/define-route.js";
import { requireIdempotencyKey } from "../../http/idempotency-key.js";
import { leftByPerson } from "../../posts/page.js";
import { type ResolutionFacts, resolutionsOf, STEP_UP_KINDS } from "../posts/actions.js";
import { CHANNEL_OVER, partOutElsewhere } from "../posts/post-detail.js";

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

const OPERATION = `SELECT o.state, o.kind, o.reason_code, o.effect, o.part_index, v.schedule_state,
    ${leftByPerson("o")} AS left, ${CHANNEL_OVER} AS channel_over
  FROM app.operations AS o
  JOIN app.post_variants AS v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
  JOIN app.channels AS c ON c.workspace_id = o.workspace_id AND c.id = o.channel_id
  WHERE o.workspace_id = $1 AND o.id = $2`;

// What the screen says next: a resolution can hand the channel back to its approvers instead of sending.
async function awaitingApproval(tx: TenantTx, workspaceId: string, operationId: string): Promise<boolean> {
  const { rows } = await tx.query<ResolutionFacts>(OPERATION, [workspaceId, operationId]);
  return rows[0]?.schedule_state === "needs_approval";
}

const PART_OUT = `SELECT 1 FROM app.operations AS mine
  WHERE mine.workspace_id = $1 AND mine.id = $2 AND ${partOutElsewhere("mine")}`;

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

type Providers = Readonly<Record<string, ChannelProvider>>;

interface LinkedRow {
  readonly provider_id: string;
  readonly provider_account_id: string;
  readonly instance_host: string | null;
  readonly handle: string | null;
}

const CHANNEL_OF = `SELECT c.provider_id, c.provider_account_id, c.instance_host, c.handle FROM app.operations AS o
  JOIN app.channels AS c ON c.workspace_id = o.workspace_id AND c.id = o.channel_id
  WHERE o.workspace_id = $1 AND o.id = $2`;

// Every part a channel sent keeps its id on its operation; a channel holds one variant of a post.
const HELD_BY_ANOTHER = `SELECT 1 FROM app.operations AS mine
  JOIN app.operations AS other ON other.workspace_id = mine.workspace_id AND other.channel_id = mine.channel_id
    AND other.variant_id <> mine.variant_id
  WHERE mine.workspace_id = $1 AND mine.id = $2 AND other.external_id = $3 LIMIT 1`;

// The id the link of a confirmed post holds, where the network's own code reads it and the link names this channel.
// Without one the link is kept as evidence alone. So is a link to another post of the channel: with its id, a later
// delete would remove that other post.
async function idFromLink(
  tx: TenantTx,
  workspaceId: string,
  operationId: string,
  link: string,
  providers: Providers,
): Promise<{ external_id?: string }> {
  const { rows } = await tx.query<LinkedRow>(CHANNEL_OF, [workspaceId, operationId]);
  const channel = rows[0];
  if (channel === undefined) return {};
  const id = providers[channel.provider_id]?.adapter.externalIdOf?.(link, {
    providerAccountId: channel.provider_account_id,
    ...(channel.instance_host === null ? {} : { instanceHost: channel.instance_host }),
    ...(channel.handle === null ? {} : { handle: channel.handle }),
  });
  if (id === undefined) return {};
  const held = await tx.query(HELD_BY_ANOTHER, [workspaceId, operationId, id]);
  return held.rows.length === 0 ? { external_id: id } : {};
}

function registerResolve<K extends readonly [string, ...string[]]>(
  app: App,
  deps: { ipHmac: IpHmac; providers: Providers; now: () => Date },
  route: { path: string; policy: "session" | "step_up"; kinds: K },
): void {
  const { ipHmac, providers, now } = deps;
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
      const linked =
        kind === "attest_published" && rest.permalink !== undefined
          ? await idFromLink(tx, scope.workspaceId, ids.operation_id, rest.permalink, providers)
          : {};
      const args = { ...rest, ...linked, ...(await newTime(tx, scope.workspaceId, kind, localDue, fold)) };
      // Both may send the post again at an instant the database makes.
      if (kind === "publish_late" || kind === "supersede") await nameNowOffset(tx, scope.workspaceId, now());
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
      // A send with no proof goes to a person instead of being cancelled, and the answer says so.
      const now = await tx.query<{ state: string }>(
        "SELECT state FROM app.operations WHERE workspace_id = $1 AND id = $2",
        [scope.workspaceId, ids.operation_id],
      );
      return { operation_id: ids.operation_id, state: now.rows[0]?.state ?? "cancelled" };
    },
  });
}

export function registerOperations(app: App, ipHmac: IpHmac, providers: Providers, now: () => Date): void {
  registerCancel(app, ipHmac);
  const deps = { ipHmac, providers, now };
  registerResolve(app, deps, { path: BASE, policy: "session", kinds: SESSION_KINDS });
  registerResolve(app, deps, { path: `${BASE}/confirmed`, policy: "step_up", kinds: STEP_UP_KINDS });
}
