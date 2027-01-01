import type { AuditAction } from "@shoutory/core/audit/actions";
import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import { callDefiner } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute, EDIT } from "../../http/define-route.js";

// The UTM presets of a workspace: a member picks one in the composer and its parameters are added to the links of one
// variant. Reads need posts.view and writes posts.edit; the definers check the caller again.
type IpHmac = (address: string) => Buffer;

const uuid = z.uuid().transform((id) => id.toLowerCase());
const workspaceParams = z.strictObject({ workspace_id: uuid });
const presetParams = z.strictObject({ workspace_id: uuid, preset_id: uuid });
const value = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^\p{Cc}]+$/u);
const fields = {
  name: value.max(60),
  source: value,
  medium: value,
  campaign: value,
  content: value.nullable(),
  term: value.nullable(),
};
const createBody = z.strictObject({
  ...fields,
  content: fields.content.optional(),
  term: fields.term.optional(),
});
const changeBody = createBody
  .partial()
  .refine((given) => Object.keys(given).length > 0, "a change names at least one field");
const VIEW = { workspace: "workspace_id", permission: "posts.view" } as const;
const BASE = "/api/v1/workspaces/{workspace_id}/utm-presets";
const COLUMNS = "id, name, source, medium, campaign, content, term, created_at, updated_at";
const MAX_PRESETS = 100;

async function readOne(tx: TenantTx, workspaceId: string, presetId: string) {
  const found = await tx.query(`SELECT ${COLUMNS} FROM app.utm_presets WHERE workspace_id = $1 AND id = $2`, [
    workspaceId,
    presetId,
  ]);
  if (found.rows[0] === undefined) throw new Refusal("not_found", "preset row not visible");
  return found.rows[0] as Record<string, unknown>;
}

// A new preset needs the four required fields; a change names the ones it moves, and the definer keeps the rest.
interface Saved {
  readonly name?: string | undefined;
  readonly source?: string | undefined;
  readonly medium?: string | undefined;
  readonly campaign?: string | undefined;
  readonly content?: string | null | undefined;
  readonly term?: string | null | undefined;
}

async function save(
  tx: TenantTx,
  workspaceId: string,
  target: string | null,
  preset: Saved,
): Promise<string> {
  const saved = await callDefiner<{ id: string }>(
    tx,
    "SELECT app.utm_preset_save($1, $2, $3, $4, $5, $6, $7, $8) AS id",
    [
      workspaceId,
      target,
      preset.name ?? null,
      preset.source ?? null,
      preset.medium ?? null,
      preset.campaign ?? null,
      preset.content ?? null,
      preset.term ?? null,
    ],
  );
  return saved.id;
}

const audited = (
  tx: TenantTx,
  request: { requestId: string; ip: Buffer },
  action: AuditAction,
  presetId: string,
) =>
  tx.query("SELECT app.audit_insert($1, 'utm_preset', $2, $3, $4, '{}'::jsonb)", [
    action,
    presetId,
    request.requestId,
    request.ip,
  ]);

function registerRead(app: App): void {
  defineRoute(app, {
    method: "get",
    path: BASE,
    policy: "session",
    access: VIEW,
    params: workspaceParams,
    handler: async ({ tx, scope }) => ({
      items: (
        await tx.query(
          `SELECT ${COLUMNS} FROM app.utm_presets WHERE workspace_id = $1 ORDER BY lower(name), id LIMIT ${MAX_PRESETS}`,
          [scope.workspaceId],
        )
      ).rows,
    }),
  });
}

function registerCreate(app: App, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "post",
    path: BASE,
    policy: "session",
    access: EDIT,
    // A create sent again, after a lost answer, is answered with the preset already made.
    idempotent: "store",
    params: workspaceParams,
    body: createBody,
    status: 201,
    handler: async ({ c, tx, scope, body, clientAddress }) => {
      const id = await save(tx, scope.workspaceId, null, body);
      await audited(tx, { requestId: c.get("requestId"), ip: ipHmac(clientAddress) }, "utm.preset_saved", id);
      return readOne(tx, scope.workspaceId, id);
    },
  });
}

function registerWrites(app: App, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "patch",
    path: `${BASE}/{preset_id}`,
    policy: "session",
    access: EDIT,
    params: presetParams,
    body: changeBody,
    handler: async ({ c, tx, scope, params, body, clientAddress }) => {
      await save(tx, scope.workspaceId, params.preset_id, {
        ...body,
        content: body.content === null ? "" : body.content,
        term: body.term === null ? "" : body.term,
      });
      await audited(
        tx,
        { requestId: c.get("requestId"), ip: ipHmac(clientAddress) },
        "utm.preset_saved",
        params.preset_id,
      );
      return readOne(tx, scope.workspaceId, params.preset_id);
    },
  });
  defineRoute(app, {
    method: "delete",
    path: `${BASE}/{preset_id}`,
    policy: "session",
    access: EDIT,
    params: presetParams,
    handler: async ({ c, tx, scope, params, clientAddress }) => {
      const removed = await callDefiner<{ removed: boolean }>(
        tx,
        "SELECT app.utm_preset_delete($1, $2) AS removed",
        [scope.workspaceId, params.preset_id],
      );
      if (!removed.removed) throw new Refusal("not_found", "preset row not visible");
      await audited(
        tx,
        { requestId: c.get("requestId"), ip: ipHmac(clientAddress) },
        "utm.preset_deleted",
        params.preset_id,
      );
      return new Response(null, { status: 204 });
    },
  });
}

export function registerUtmPresets(app: App, options: { auth: { ipHmac: IpHmac } }): void {
  registerRead(app);
  registerCreate(app, options.auth.ipHmac);
  registerWrites(app, options.auth.ipHmac);
}
