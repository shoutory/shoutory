import {
  AUDIT_EXPORT,
  AUDIT_EXPORT_HEADER,
  auditExportCells,
  type ExportRow,
} from "@shoutory/core/audit/export";
import { csvHead, csvRows } from "@shoutory/core/export/csv";
import { listedPages, type StorageDriver, StorageError } from "@shoutory/core/storage";
import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import { z } from "zod";
import type { Logger } from "../logging/logger.js";
import type { OutboxHandlers } from "./outbox-relay.js";

export interface ExportDeps {
  readonly pool: AppPool;
  readonly storage: StorageDriver;
  readonly now: Date;
  /** The byte cap of the file; the caller passes the one constant, a test passes a small one. */
  readonly maxBytes?: number;
  readonly logger?: Logger;
}

interface Page extends Omit<ExportRow, "at"> {
  readonly at_cursor: string;
}

const DAY_MS = 86_400_000;

const PAGE = `
  SELECT id, to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at_iso, at::text AS at_cursor,
    actor_kind, actor_ref, actor_name, actor_deleted, action, resource_kind, resource_id, request_id, metadata
  FROM app.audit_export_page($1, $2, $3, $4::timestamptz, $5, $6)`;

// The rows come one batch per pull, each batch in its own short transaction, so nothing waits on the store while a
// transaction is open and the file is never held whole in memory.
function fileStream(
  deps: ExportDeps,
  ids: { exportId: string; workspaceId: string },
  count: { rows: number },
) {
  const encoder = new TextEncoder();
  let started = false;
  let after: Page | undefined;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!started) {
        started = true;
        controller.enqueue(encoder.encode(csvHead(AUDIT_EXPORT_HEADER)));
        return;
      }
      const page = await withSystem(deps.pool, "audit_export", (tx) =>
        tx.query<Page>(PAGE, [
          ids.exportId,
          ids.workspaceId,
          deps.now,
          after?.at_cursor ?? null,
          after?.id ?? null,
          AUDIT_EXPORT.batch,
        ]),
      );
      const last = page.rows[page.rows.length - 1];
      if (!last) return controller.close();
      after = last;
      count.rows += page.rows.length;
      const cells = page.rows.map((row) => auditExportCells({ ...row, at: row.at_iso }));
      controller.enqueue(encoder.encode(csvRows(cells)));
    },
  });
}

// Whether the run still held the export when it ended: the row must still name the file this run wrote. A run that does
// not (its lease ended and another claim took the export) leaves the row alone.
async function end(
  deps: ExportDeps,
  ids: { exportId: string; workspaceId: string },
  claimed: string,
  outcome: { ready: boolean; reason: string | null; rows: number; bytes: number },
): Promise<boolean> {
  const ended = await withSystem(deps.pool, "audit_export", (tx) =>
    tx.query<{ held: boolean }>("SELECT app.audit_export_end($1, $2, $3, $4, $5, $6, $7, $8) AS held", [
      ids.exportId,
      ids.workspaceId,
      claimed,
      outcome.ready,
      outcome.reason,
      outcome.rows,
      outcome.bytes,
      outcome.ready ? new Date(deps.now.getTime() + AUDIT_EXPORT.keepDays * DAY_MS) : null,
    ]),
  );
  return ended.rows[0]?.held === true;
}

/** Builds one export's file. The job names the export and its workspace only; who may read is decided again here. */
export async function runAuditExport(
  deps: ExportDeps,
  ids: { exportId: string; workspaceId: string },
): Promise<void> {
  const claimed = await withSystem(deps.pool, "audit_export", (tx) =>
    tx.query<{ object_key: string }>("SELECT object_key FROM app.audit_export_claim($1, $2, $3, $4)", [
      ids.exportId,
      ids.workspaceId,
      deps.now,
      AUDIT_EXPORT.leaseSeconds,
    ]),
  );
  const key = claimed.rows[0]?.object_key;
  if (key === undefined) return;
  const count = { rows: 0 };
  try {
    await deps.storage.put(key, fileStream(deps, ids, count), deps.maxBytes ?? AUDIT_EXPORT.maxBytes);
  } catch (error) {
    const tooLarge = error instanceof StorageError && error.kind === "too_large";
    await end(deps, ids, key, {
      ready: false,
      reason: tooLarge ? "limit_reached" : "failed",
      rows: 0,
      bytes: 0,
    });
    if (tooLarge) return;
    throw error;
  }
  const stored = await deps.storage.head(key);
  const held = await end(deps, ids, key, {
    ready: true,
    reason: null,
    rows: count.rows,
    bytes: stored?.size ?? 0,
  });
  if (!held) await deps.storage.delete(key);
}

const payloadSchema = z.object({ export_id: z.uuid() });

/** The relay's handler for a requested export: the event carries the export id, and its workspace is the row's own. */
export function auditExportHandler(deps: Omit<ExportDeps, "now" | "maxBytes">): OutboxHandlers[string] {
  return async (event) => {
    if (event.workspaceId === null) throw new Error("an audit export event names no workspace");
    const { export_id: exportId } = payloadSchema.parse(event.payload);
    await runAuditExport({ ...deps, now: new Date() }, { exportId, workspaceId: event.workspaceId });
  };
}

const EXPORT_FOLDER = "audit-exports/";

// Files that no row names: a run that lost its lease and could not delete its file, or a row removed before its file.
async function sweepOrphans(deps: Omit<ExportDeps, "maxBytes">): Promise<void> {
  for await (const keys of listedPages(deps.storage, EXPORT_FOLDER)) {
    if (keys.length === 0) continue;
    const named = await withSystem(deps.pool, "audit_export", (tx) =>
      tx.query<{ object_key: string }>("SELECT object_key FROM app.audit_export_keys_named($1::text[])", [
        keys,
      ]),
    );
    const live = new Set(named.rows.map((row) => row.object_key));
    for (const key of keys) if (!live.has(key)) await deps.storage.delete(key);
  }
}

/** Deletes the file of each expired export, and only then its row, so a store that is down is retried next time. */
export async function sweepAuditExports(deps: Omit<ExportDeps, "maxBytes">): Promise<void> {
  await sweepExpired(deps);
  await sweepOrphans(deps);
}

async function sweepExpired(deps: Omit<ExportDeps, "maxBytes">): Promise<void> {
  const due = await withSystem(deps.pool, "audit_export", (tx) =>
    tx.query<{ id: string; workspace_id: string; object_key: string | null }>(
      "SELECT id, workspace_id, object_key FROM app.audit_exports_expired($1, 200)",
      [deps.now],
    ),
  );
  for (const row of due.rows) {
    if (row.object_key) await deps.storage.delete(row.object_key);
    await withSystem(deps.pool, "audit_export", (tx) =>
      tx.query("SELECT app.audit_export_remove($1, $2)", [row.id, row.workspace_id]),
    );
  }
}
