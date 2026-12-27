import { AUDIT_EXPORT } from "@shoutory/core/audit/export";
import type { StorageDriver } from "@shoutory/core/storage";
import type { TenantTx } from "@shoutory/db/context";
import type { Context } from "hono";
import { z } from "zod";
import { definerRefusal } from "../../errors/definer-refusal.js";
import { errorBody, Refusal } from "../../errors/refusal.js";
import { attachmentNamed } from "../../http/content-disposition.js";
import { type App, type AppEnv, defineRoute } from "../../http/define-route.js";
import { pageAnswer, pageQuery } from "../../http/input.js";

export interface ExportRouteDeps {
  readonly storage: StorageDriver;
  readonly now: () => number;
  readonly ipHmac: (address: string) => Buffer;
}

const uuid = z.uuid().transform((id) => id.toLowerCase());
const workspaceParams = z.strictObject({ workspace_id: uuid });
const exportParams = z.strictObject({ workspace_id: uuid, export_id: uuid });
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const range = z.strictObject({ from: day, to: day });

interface ExportRow {
  readonly id: string;
  readonly state: "queued" | "generating" | "ready" | "failed";
  readonly reason: string | null;
  readonly row_count: number | null;
  readonly byte_size: string | null;
  readonly object_key: string | null;
  readonly from_day: string;
  readonly to_day: string;
  readonly created_at: Date;
  readonly expires_at: Date | null;
}

const COLUMNS = `id, state, reason, row_count, byte_size, object_key, from_day::text AS from_day,
  to_day::text AS to_day, created_at, expires_at`;

// A file past its seven days reads as expired even before the sweep has removed it.
const stateOf = (row: ExportRow, now: Date): string =>
  row.state === "ready" && row.expires_at !== null && row.expires_at <= now ? "expired" : row.state;

const view = (row: ExportRow, now: Date) => ({
  id: row.id,
  state: stateOf(row, now),
  reason: row.reason,
  row_count: row.row_count,
  byte_size: row.byte_size === null ? null : Number(row.byte_size),
  from: row.from_day,
  to: row.to_day,
  created_at: row.created_at,
  expires_at: row.expires_at,
});

// A browser that follows a link asks for a page, so it is sent to the audit page, which says the file expired; any
// other client gets the error body.
const expired = (c: Context<AppEnv>, workspaceId: string): Response =>
  /\btext\/html\b/.test(c.req.header("accept") ?? "")
    ? c.redirect(`/w/${workspaceId}/settings/audit?export=expired`, 303)
    : c.json(
        errorBody(
          c,
          new Refusal("not_found", "the export has expired", { details: { reason: "export_expired" } }),
        ),
        410,
      );

function registerRequest(app: App, deps: ExportRouteDeps): void {
  defineRoute(app, {
    method: "post",
    path: "/api/v1/workspaces/{workspace_id}/audit-exports",
    policy: "step_up",
    access: { workspace: "workspace_id", permission: "audit.read" },
    params: workspaceParams,
    body: range,
    status: 201,
    handler: async ({ c, tx, scope, body, clientAddress }) => {
      const made = await tx
        .query<{ id: string }>("SELECT app.audit_export_request($1, $2, $3, $4, $5, $6, $7, $8) AS id", [
          scope.workspaceId,
          body.from,
          body.to,
          new Date(deps.now()),
          AUDIT_EXPORT.maxRows,
          AUDIT_EXPORT.leaseSeconds,
          c.get("requestId"),
          deps.ipHmac(clientAddress),
        ])
        .catch((error: unknown) => {
          throw definerRefusal(error) ?? error;
        });
      return { id: made.rows[0]?.id, state: "queued" };
    },
  });
}

async function readExport(tx: TenantTx, workspaceId: string, exportId: string): Promise<ExportRow> {
  const found = await tx.query<ExportRow>(
    `SELECT ${COLUMNS} FROM app.audit_exports WHERE id = $1 AND workspace_id = $2`,
    [exportId, workspaceId],
  );
  const row = found.rows[0];
  if (!row) throw new Refusal("not_found", "no such export");
  return row;
}

function registerRead(app: App, deps: ExportRouteDeps): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/workspaces/{workspace_id}/audit-exports",
    policy: "session",
    access: { workspace: "workspace_id", permission: "audit.read" },
    params: workspaceParams,
    query: pageQuery,
    handler: async ({ c, tx, scope, query }) => {
      const found = await tx.query<ExportRow>(
        `SELECT ${COLUMNS} FROM app.audit_exports WHERE workspace_id = $1 AND ($3::uuid IS NULL OR id < $3)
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
    path: "/api/v1/workspaces/{workspace_id}/audit-exports/{export_id}",
    policy: "session",
    access: { workspace: "workspace_id", permission: "audit.read" },
    params: exportParams,
    handler: async ({ tx, scope, params }) =>
      view(await readExport(tx, scope.workspaceId, params.export_id), new Date(deps.now())),
  });
  defineRoute(app, {
    method: "get",
    path: "/api/v1/workspaces/{workspace_id}/audit-exports/{export_id}/download",
    policy: "session",
    access: { workspace: "workspace_id", permission: "audit.read", split: true },
    params: exportParams,
    handler: async ({ c, scoped, params }) => {
      const row = await scoped(false, (tx, scope) => readExport(tx, scope.workspaceId, params.export_id));
      if (stateOf(row, new Date(deps.now())) === "expired") return expired(c, params.workspace_id);
      if (row.state !== "ready" || row.object_key === null) {
        throw new Refusal("conflict", "the export is not ready", { details: { reason: "export_not_ready" } });
      }
      const file = await deps.storage.get(row.object_key);
      if (file === null) return expired(c, params.workspace_id);
      return new Response(file, {
        status: 200,
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "cache-control": "no-store",
          "content-disposition": attachmentNamed(`audit-${row.from_day}-${row.to_day}.csv`),
        },
      });
    },
  });
}

export function registerAuditExports(app: App, deps: ExportRouteDeps): void {
  registerRequest(app, deps);
  registerRead(app, deps);
}
