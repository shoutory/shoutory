import type { StorageDriver } from "@shoutory/core/storage";
import type { TenantTx } from "@shoutory/db/context";
import type { Context } from "hono";
import { z } from "zod";
import type { AuthService } from "../../auth/auth.js";
import { callDefiner } from "../../errors/definer-refusal.js";
import { errorBody, Refusal } from "../../errors/refusal.js";
import { attachmentNamed } from "../../http/content-disposition.js";
import { type App, type AppEnv, defineRoute } from "../../http/define-route.js";
import { requireIdempotencyKey } from "../../http/idempotency-key.js";
import { pageAnswer, pageQuery } from "../../http/input.js";

export interface LifecycleRouteDeps {
  readonly storage: StorageDriver;
  readonly now: () => number;
  readonly auth: Pick<AuthService, "ipHmac" | "subjectHmac">;
}

const uuid = z.uuid().transform((id) => id.toLowerCase());
const workspaceParams = z.strictObject({ workspace_id: uuid });
const exportParams = z.strictObject({ workspace_id: uuid, export_id: uuid });
const fileParams = z.strictObject({
  workspace_id: uuid,
  export_id: uuid,
  // A table file, the manifest, or the copy of a channel's picture.
  name: z.string().regex(/^([a-z0-9_]{1,64}\.(jsonl|json)|channel-[0-9a-f-]{36}\.webp)$/),
});
const mediaParams = z.strictObject({ workspace_id: uuid, export_id: uuid, asset_id: uuid });
const contactParams = z.strictObject({ workspace_id: uuid, contact_id: uuid });
const typedName = z.strictObject({ typed_name: z.string().min(1).max(256) });

interface ExportRow {
  readonly id: string;
  readonly state: "queued" | "generating" | "ready" | "failed";
  readonly reason: string | null;
  readonly byte_size: string | null;
  readonly object_key: string | null;
  readonly created_at: Date;
  readonly expires_at: Date;
}

const COLUMNS = "id, state, reason, byte_size, object_key, created_at, expires_at";

// A file past its seven days reads as expired even before the sweep has removed it.
const stateOf = (row: ExportRow, now: Date): string =>
  row.state === "ready" && row.expires_at <= now ? "expired" : row.state;

const view = (row: ExportRow, now: Date) => ({
  id: row.id,
  state: stateOf(row, now),
  reason: row.reason,
  byte_size: row.byte_size === null ? null : Number(row.byte_size),
  created_at: row.created_at,
  expires_at: row.expires_at,
});

const expired = () =>
  new Refusal("not_found", "the export has expired", { details: { reason: "export_expired" } });
const gone = (c: Context<AppEnv>): Response => c.json(errorBody(c, expired()), 410);

async function readyExport(
  tx: TenantTx,
  workspaceId: string,
  exportId: string,
  now: Date,
): Promise<ExportRow> {
  const found = await tx.query<ExportRow>(
    `SELECT ${COLUMNS} FROM app.data_export_jobs WHERE id = $1 AND workspace_id = $2`,
    [exportId, workspaceId],
  );
  const row = found.rows[0];
  if (!row) throw new Refusal("not_found", "no such export");
  if (stateOf(row, now) === "expired") throw expired();
  if (row.state !== "ready" || row.object_key === null) {
    throw new Refusal("conflict", "the export is not ready", { details: { reason: "export_not_ready" } });
  }
  return row;
}

const tableType = (name: string) => {
  if (name.endsWith(".webp")) return "image/webp";
  return name.endsWith(".jsonl") ? "application/x-ndjson; charset=utf-8" : "application/json; charset=utf-8";
};

// A medium keeps the type it was stored with; any other file of an export is JSON, JSON lines or a channel's picture.
const fileResponse = (file: ReadableStream<Uint8Array>, name: string, type = tableType(name)): Response =>
  new Response(file, {
    status: 200,
    headers: {
      "content-type": type,
      "cache-control": "no-store",
      "content-disposition": attachmentNamed(name),
    },
  });

function registerExportRequest(app: App, deps: LifecycleRouteDeps): void {
  defineRoute(app, {
    method: "post",
    path: "/api/v1/workspaces/{workspace_id}/data-exports",
    policy: "step_up",
    // Split, so a workspace in its deletion grace (which is read-only) can still be exported.
    access: { workspace: "workspace_id", permission: "data.export", split: true },
    params: workspaceParams,
    status: 201,
    idempotent: "store",
    handler: ({ c, params, clientAddress, scoped }) =>
      scoped(
        false,
        async (tx) => {
          const made = await callDefiner<{ id: string }>(
            tx,
            "SELECT app.request_workspace_export($1, $2, $3, $4) AS id",
            [params.workspace_id, new Date(deps.now()), c.get("requestId"), deps.auth.ipHmac(clientAddress)],
          );
          return { id: made.id, state: "queued" };
        },
        { answer: true },
      ),
  });
}

function registerExportRead(app: App, deps: LifecycleRouteDeps): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/workspaces/{workspace_id}/data-exports",
    policy: "session",
    access: { workspace: "workspace_id", permission: "data.export" },
    params: workspaceParams,
    query: pageQuery,
    handler: async ({ c, tx, scope, query }) => {
      const found = await tx.query<ExportRow>(
        `SELECT ${COLUMNS} FROM app.data_export_jobs WHERE workspace_id = $1 AND ($3::uuid IS NULL OR id < $3)
         ORDER BY id DESC LIMIT $2`,
        [scope.workspaceId, query.limit, query.cursor ?? null],
      );
      const now = new Date(deps.now());
      return pageAnswer(
        c,
        found.rows.map((row) => view(row, now)),
        query.limit,
      );
    },
  });
  defineRoute(app, {
    method: "get",
    path: "/api/v1/workspaces/{workspace_id}/data-exports/{export_id}",
    policy: "session",
    access: { workspace: "workspace_id", permission: "data.export" },
    params: exportParams,
    handler: async ({ tx, scope, params }) => {
      const found = await tx.query<ExportRow>(
        `SELECT ${COLUMNS} FROM app.data_export_jobs WHERE id = $1 AND workspace_id = $2`,
        [params.export_id, scope.workspaceId],
      );
      if (!found.rows[0]) throw new Refusal("not_found", "no such export");
      return view(found.rows[0], new Date(deps.now()));
    },
  });
}

function registerExportDownload(app: App, deps: LifecycleRouteDeps): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/workspaces/{workspace_id}/data-exports/{export_id}/files/{name}",
    policy: "session",
    access: { workspace: "workspace_id", permission: "data.export", split: true },
    params: fileParams,
    handler: async ({ c, scoped, params }) => {
      const row = await scoped(false, (tx, scope) =>
        readyExport(tx, scope.workspaceId, params.export_id, new Date(deps.now())).catch((error: unknown) => {
          if (error instanceof Refusal && error.details?.reason === "export_expired") return undefined;
          throw error;
        }),
      );
      if (row === undefined) return gone(c);
      const file = await deps.storage.get(`${row.object_key}${params.name}`);
      if (file === null) throw new Refusal("not_found", "no such file");
      return fileResponse(file, params.name);
    },
  });
  // The manifest names media by object key; the app serves each one through this route until the export expires.
  defineRoute(app, {
    method: "get",
    path: "/api/v1/workspaces/{workspace_id}/data-exports/{export_id}/assets/{asset_id}",
    policy: "session",
    access: { workspace: "workspace_id", permission: "data.export", split: true },
    params: mediaParams,
    handler: async ({ c, scoped, params }) => {
      const stored = await scoped(false, async (tx, scope) => {
        try {
          await readyExport(tx, scope.workspaceId, params.export_id, new Date(deps.now()));
        } catch (error) {
          if (error instanceof Refusal && error.details?.reason === "export_expired") return undefined;
          throw error;
        }
        const found = await tx.query<{ object_key: string; mime: string | null; file_name: string }>(
          "SELECT object_key, mime, file_name FROM app.media_assets WHERE workspace_id = $1 AND id = $2",
          [scope.workspaceId, params.asset_id],
        );
        if (!found.rows[0]) throw new Refusal("not_found", "no such medium");
        return found.rows[0];
      });
      if (stored === undefined) return gone(c);
      const file = await deps.storage.get(stored.object_key);
      if (file === null) throw new Refusal("not_found", "no such file");
      return fileResponse(file, stored.file_name, stored.mime ?? "application/octet-stream");
    },
  });
}

const GRACE_MS = 30 * 24 * 3600 * 1000;

// Every member may read it: the banner of a workspace in its grace shows in all of its screens.
function registerDeletionState(app: App): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/workspaces/{workspace_id}/deletion",
    policy: "session",
    access: { workspace: "workspace_id" },
    params: workspaceParams,
    handler: async ({ tx, params }) => {
      const found = await tx.query<{ requested: Date | null }>(
        "SELECT deletion_requested_at AS requested FROM app.workspaces WHERE id = $1",
        [params.workspace_id],
      );
      const requested = found.rows[0]?.requested ?? null;
      return {
        requested_at: requested,
        purge_after: requested === null ? null : new Date(requested.getTime() + GRACE_MS),
      };
    },
  });
}

function registerDeletion(app: App, deps: LifecycleRouteDeps): void {
  defineRoute(app, {
    method: "post",
    path: "/api/v1/workspaces/{workspace_id}/deletion",
    policy: "step_up",
    access: { workspace: "workspace_id", permission: "workspace.danger", split: true },
    params: workspaceParams,
    body: typedName,
    status: 201,
    handler: ({ c, params, body, clientAddress, scoped }) => {
      requireIdempotencyKey(c);
      return scoped(false, async (tx) => {
        const done = await callDefiner<{ purge_after: Date }>(
          tx,
          "SELECT app.request_workspace_deletion($1, $2, $3, $4, $5, $6) AS purge_after",
          [
            params.workspace_id,
            body.typed_name,
            new Date(deps.now()),
            c.get("requestId"),
            deps.auth.ipHmac(clientAddress),
            deps.auth.subjectHmac(params.workspace_id),
          ],
        );
        return { id: params.workspace_id, purge_after: done.purge_after };
      });
    },
  });
  defineRoute(app, {
    method: "post",
    path: "/api/v1/workspaces/{workspace_id}/deletion/restore",
    policy: "step_up",
    access: { workspace: "workspace_id", permission: "workspace.danger", split: true },
    params: workspaceParams,
    handler: ({ c, params, clientAddress, scoped }) => {
      requireIdempotencyKey(c);
      return scoped(false, async (tx) => {
        await callDefiner(tx, "SELECT app.restore_workspace($1, $2, $3, $4)", [
          params.workspace_id,
          new Date(deps.now()),
          c.get("requestId"),
          deps.auth.ipHmac(clientAddress),
        ]);
        return { id: params.workspace_id };
      });
    },
  });
}

function registerContactErasure(app: App, deps: LifecycleRouteDeps): void {
  defineRoute(app, {
    method: "post",
    path: "/api/v1/workspaces/{workspace_id}/portal-contacts/{contact_id}/erasure",
    policy: "step_up",
    access: { workspace: "workspace_id", permission: "portal.manage" },
    params: contactParams,
    status: 201,
    handler: async ({ c, tx, params, clientAddress }) => {
      requireIdempotencyKey(c);
      const made = await callDefiner<{ id: string }>(
        tx,
        "SELECT app.request_erasure($1, $2, $3, $4, $5, $6) AS id",
        [
          "portal_contact",
          params.contact_id,
          params.workspace_id,
          c.get("requestId"),
          deps.auth.ipHmac(clientAddress),
          deps.auth.subjectHmac(params.contact_id),
        ],
      );
      return { id: made.id, state: "queued" };
    },
  });
}

export function registerWorkspaceDataLifecycle(app: App, deps: LifecycleRouteDeps): void {
  registerExportRequest(app, deps);
  registerExportRead(app, deps);
  registerExportDownload(app, deps);
  registerDeletionState(app);
  registerDeletion(app, deps);
  registerContactErasure(app, deps);
}
