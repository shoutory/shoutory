import { createHash } from "node:crypto";
import type { AuditAction } from "@shoutory/core/audit/actions";
import { seal } from "@shoutory/core/crypto";
import type { KeyProvider } from "@shoutory/core/keys";
import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import { ensureSalt, sealedParams } from "../../channels/credentials.js";
import { callDefiner } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";
import type { Logger } from "../../logging/logger.js";
import {
  EVENT_GROUPS,
  messageText,
  sealedAddress,
  TARGET_KINDS,
  type TargetKind,
} from "../../notify/targets/kinds.js";
import { notificationTargetAad, openTarget } from "../../notify/targets/secret.js";
import { sendToTarget, type TargetFetchFor } from "../../notify/targets/send.js";

// The team-chat targets of a workspace. Every route needs settings.manage. A save and a rotate also need a recent
// step-up, since they take an address that can post into a chat; a delete and a test need only the session. The address
// is sealed here and never read back: the answers carry the name, the kind and the groups, nothing of it. The test
// message is sent outside any transaction and answers one verdict.
type IpHmac = (address: string) => Buffer;

const BASE = "/api/v1/workspaces/{workspace_id}/notification-targets";
const MANAGE = { workspace: "workspace_id", permission: "settings.manage" } as const;
const MANAGE_SPLIT = { ...MANAGE, split: true } as const;
const MAX_RETRY_SECONDS = 300;

const workspaceParams = z.strictObject({ workspace_id: z.uuid().transform((id) => id.toLowerCase()) });
const targetParams = z.strictObject({
  workspace_id: z.uuid().transform((id) => id.toLowerCase()),
  id: z.uuid().transform((id) => id.toLowerCase()),
});

// The address fields are plain strings here: a form that does not fit the kind is answered by the one refusal of an
// address that is not allowed, not by a shape error that would say which part was wrong.
const body = z.strictObject({
  kind: z.enum(TARGET_KINDS),
  name: z
    .string()
    .min(1)
    .max(60)
    // biome-ignore lint/suspicious/noControlCharactersInRegex: a name with a control character is refused
    .refine((value) => !/[\u0000-\u001f\u007f]/.test(value)),
  event_groups: z.array(z.enum(EVENT_GROUPS)).min(1).max(EVENT_GROUPS.length),
  url: z.string().max(2048).optional(),
  token: z.string().max(128).optional(),
  chat_id: z.string().max(64).optional(),
});
type Body = z.infer<typeof body>;

const addressNotAllowed = () =>
  new Refusal("unprocessable_content", "the address is not one the kind allows", {
    details: { reason: "address_not_allowed" },
  });

const LIST = `SELECT id, kind, name, event_groups, failing_since, last_error_code
  FROM app.notification_targets WHERE workspace_id = $1 ORDER BY created_at, id`;
const ONE =
  "SELECT id, kind, name, event_groups, generation FROM app.notification_targets WHERE workspace_id = $1 AND id = $2";

interface Request {
  readonly workspaceId: string;
  readonly requestId: string;
  readonly address: string;
}
const audited = (
  tx: TenantTx,
  request: Request,
  ipHmac: IpHmac,
  action: AuditAction,
  id: string,
  kind: string,
) =>
  tx.query("SELECT app.audit_insert($1, 'notification_target', $2, $3, $4, $5::jsonb)", [
    action,
    id,
    request.requestId,
    ipHmac(request.address),
    JSON.stringify({ kind }),
  ]);

async function save(
  tx: TenantTx,
  keys: KeyProvider,
  workspaceId: string,
  input: Body,
  held: { id: string; generation: number } | undefined,
): Promise<{ id: string; generation: number }> {
  const secret = sealedAddress(input.kind, input);
  if (secret === null) throw addressNotAllowed();
  const salt = await ensureSalt(tx, workspaceId);
  const id = held?.id ?? ((await tx.query("SELECT uuidv7() AS id")).rows[0]?.id as string);
  const generation = held === undefined ? 1 : held.generation + 1;
  const stored = seal(secret, notificationTargetAad(workspaceId, id, generation), keys, salt);
  await callDefiner(
    tx,
    "SELECT app.notification_target_save($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)",
    [workspaceId, id, input.kind, input.name, input.event_groups, generation, ...sealedParams(stored)],
  );
  return { id, generation };
}

const shown = (input: Body, id: string) => ({
  id,
  kind: input.kind,
  name: input.name,
  event_groups: input.event_groups,
});

function registerWrites(app: App, keys: KeyProvider, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "post",
    path: BASE,
    policy: "step_up",
    access: MANAGE,
    status: 201,
    params: workspaceParams,
    body,
    handler: async ({ c, tx, scope, body: input, clientAddress }) => {
      const { id } = await save(tx, keys, scope.workspaceId, input, undefined);
      const request = {
        workspaceId: scope.workspaceId,
        requestId: c.get("requestId"),
        address: clientAddress,
      };
      await audited(tx, request, ipHmac, "notification.target_created", id, input.kind);
      return shown(input, id);
    },
  });
  defineRoute(app, {
    method: "put",
    path: `${BASE}/{id}`,
    policy: "step_up",
    access: MANAGE,
    params: targetParams,
    body,
    handler: async ({ c, tx, scope, params, body: input, clientAddress }) => {
      const found = (await tx.query(ONE, [scope.workspaceId, params.id])).rows[0] as
        | { id: string; generation: number }
        | undefined;
      if (found === undefined) throw new Refusal("not_found", "no such target");
      await save(tx, keys, scope.workspaceId, input, found);
      const request = {
        workspaceId: scope.workspaceId,
        requestId: c.get("requestId"),
        address: clientAddress,
      };
      await audited(tx, request, ipHmac, "notification.target_rotated", found.id, input.kind);
      return shown(input, found.id);
    },
  });
}

function registerReads(app: App, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "get",
    path: BASE,
    policy: "session",
    access: MANAGE,
    params: workspaceParams,
    handler: async ({ tx, scope }) => (await tx.query(LIST, [scope.workspaceId])).rows,
  });
  defineRoute(app, {
    method: "delete",
    path: `${BASE}/{id}`,
    policy: "session",
    access: MANAGE,
    params: targetParams,
    handler: async ({ c, tx, scope, params, clientAddress }) => {
      const kind = (
        (await tx.query(ONE, [scope.workspaceId, params.id])).rows[0] as { kind: string } | undefined
      )?.kind;
      await callDefiner(tx, "SELECT app.notification_target_delete($1, $2)", [scope.workspaceId, params.id]);
      const request = {
        workspaceId: scope.workspaceId,
        requestId: c.get("requestId"),
        address: clientAddress,
      };
      await audited(tx, request, ipHmac, "notification.target_deleted", params.id, kind ?? "unknown");
      return { id: params.id };
    },
  });
}

// The key is a digest, so the throttle table holds no workspace id.
async function spendToken(tx: TenantTx, workspaceId: string): Promise<void> {
  const key = createHash("sha256").update(`target_test_message\0${workspaceId}`).digest("hex");
  const taken = await tx.query<{ allowed: boolean; retry_after_seconds: number }>(
    "SELECT * FROM app.bucket_take($1, 'target_test_message', 1)",
    [key],
  );
  const row = taken.rows[0];
  if (row?.allowed !== true) {
    throw new Refusal("too_many_requests", "too many test messages", {
      retryAfterSeconds: Math.min(Math.max(1, row?.retry_after_seconds ?? 1), MAX_RETRY_SECONDS),
    });
  }
}

function registerTest(app: App, keys: KeyProvider, fetchFor: TargetFetchFor, logger: Logger): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/{id}/test`,
    policy: "session",
    access: MANAGE_SPLIT,
    params: targetParams,
    body: z.strictObject({}),
    handler: async ({ scoped, params }) => {
      const opened = await scoped(true, async (tx, scope) => {
        const target = await openTarget(tx, keys, scope.workspaceId, params.id);
        if (target.state === "none") throw new Refusal("not_found", "no such target");
        if (target.state === "unusable") {
          throw new Refusal("conflict", "the saved address cannot be used", {
            details: { reason: "key_unusable" },
          });
        }
        await spendToken(tx, scope.workspaceId);
        return target;
      });
      const kind: TargetKind = opened.kind;
      const sent = await sendToTarget(fetchFor(kind), kind, opened.secret, messageText("test", undefined), {
        logger,
      });
      if (sent.result === "sent") return { ok: true };
      const cause = sent.result === "failed" ? sent.cause : "upstream_error";
      logger.warn({ target: params.id, cause }, "a team chat test message failed");
      return { ok: false, cause };
    },
  });
}

export function registerNotificationTargets(
  app: App,
  options: { keys: KeyProvider; targetFetch: TargetFetchFor; auth: { ipHmac: IpHmac }; logger: Logger },
): void {
  registerReads(app, options.auth.ipHmac);
  registerWrites(app, options.keys, options.auth.ipHmac);
  registerTest(app, options.keys, options.targetFetch, options.logger);
}
