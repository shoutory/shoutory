import type { AuditRowFacts } from "@shoutory/core/audit/projection";
import type { AuditKeys } from "@shoutory/core/audit/signing";
import type { StorageDriver } from "@shoutory/core/storage";
import { z } from "zod";
import { type App, defineRoute } from "../../http/define-route.js";
import { pageAnswer } from "../../http/input.js";
import { registerAuditExports } from "./export.js";
import { logQuery } from "./filters.js";
import { registerOrgLog } from "./org-log.js";
import { presentAuditRows } from "./present.js";
import { registerAuditRetention } from "./retention.js";
import { registerAuditVerify } from "./verify.js";

export interface AuditRouteDeps {
  /** Without a store the routes that read or write objects are not registered. */
  readonly storage: StorageDriver | undefined;
  readonly keys: AuditKeys;
  readonly now: () => number;
  /** The keyed digest of a caller's address, as the other audited routes write it. */
  readonly ipHmac: (address: string) => Buffer;
}

// The keyed address digest and the chain hashes of a row stay in the database.

const params = z.strictObject({ workspace_id: z.uuid().transform((id) => id.toLowerCase()) });

// The cursor is a row id, resolved to its position inside this workspace: a foreign or unknown id resolves to nothing
// and the page is empty, never a seek from another workspace's row. The seek is `at <= c.at` plus the tie-break, so
// the (workspace_id, at DESC) index bounds the scan; a row-value comparison would not use it. Rows older than the
// retention in force are hidden until their partition is dropped.
const PAGE = `
  SELECT l.id, l.at, l.actor_kind, l.actor_ref, l.action, l.resource_kind, l.resource_id, l.request_id, l.metadata
  FROM app.audit_logs l
  LEFT JOIN app.audit_logs c ON c.workspace_id = $1 AND c.id = $3
  WHERE l.workspace_id = $1
    AND l.at >= (app.audit_retention_cutoff($1, $4)::timestamp AT TIME ZONE 'UTC')
    AND ($3::uuid IS NULL OR (l.at <= c.at AND (l.at < c.at OR l.id < c.id)))
    AND ($5::text IS NULL OR l.actor_ref = $5)
    AND ($6::text IS NULL OR l.action = $6)
    AND ($7::text IS NULL OR l.resource_kind = $7)
    AND ($8::text IS NULL OR l.resource_id = $8)
    AND ($9::date IS NULL OR l.at >= ($9::date::timestamp AT TIME ZONE 'UTC'))
    AND ($10::date IS NULL OR l.at < (($10::date + 1)::timestamp AT TIME ZONE 'UTC'))
  ORDER BY l.at DESC, l.id DESC
  LIMIT $2`;

export function registerAudit(app: App, deps: AuditRouteDeps): void {
  if (deps.storage) {
    registerAuditVerify(app, { storage: deps.storage, keys: deps.keys, now: deps.now });
    registerAuditExports(app, { storage: deps.storage, now: deps.now, ipHmac: deps.ipHmac });
  }
  registerAuditRetention(app, deps.ipHmac);
  registerOrgLog(app, deps.now);
  defineRoute(app, {
    method: "get",
    path: "/api/v1/workspaces/{workspace_id}/audit-logs",
    policy: "session",
    access: { workspace: "workspace_id", permission: "audit.read" },
    params,
    query: logQuery,
    handler: async ({ c, tx, scope, query }) => {
      const found = await tx.query<AuditRowFacts>(PAGE, [
        scope.workspaceId,
        query.limit,
        query.cursor ?? null,
        new Date(deps.now()),
        query.actor ?? null,
        query.action ?? null,
        query.resource_kind ?? null,
        query.resource_id ?? null,
        query.from ?? null,
        query.to ?? null,
      ]);
      const rows = await presentAuditRows(tx, found.rows);
      return pageAnswer(c, rows, query.limit, "id");
    },
  });
}
