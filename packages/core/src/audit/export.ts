import { type AuditRowFacts, projectAuditRow } from "./projection.js";

/** The limits of one audit export, shared by the request that checks them and the job that keeps to them. */
export const AUDIT_EXPORT = {
  maxRows: 250_000,
  maxBytes: 128 * 1024 * 1024,
  /** Rows read per batch. */
  batch: 5_000,
  /** How long a queued or running export may hold the one slot of its workspace. */
  leaseSeconds: 30 * 60,
  keepDays: 7,
} as const;

export const AUDIT_EXPORT_HEADER = [
  "id",
  "at",
  "actor_kind",
  "actor_id",
  "actor_name",
  "action",
  "resource_kind",
  "resource_id",
  "request_id",
  "metadata",
] as const;

export interface ExportRow extends AuditRowFacts {
  /** The time with its microseconds, in UTC. */
  readonly at_iso: string;
  readonly actor_name: string | null;
  readonly actor_deleted: boolean;
}

/** One line of the file: the shared projection, so a metadata key a reader may not see is not in the file either. */
export function auditExportCells(row: ExportRow): string[] {
  const shown = projectAuditRow(row);
  return [
    shown.id,
    row.at_iso,
    shown.actor_kind,
    shown.actor_ref,
    row.actor_deleted ? "deleted" : (row.actor_name ?? ""),
    shown.action,
    shown.resource_kind,
    shown.resource_id,
    shown.request_id ?? "",
    JSON.stringify(shown.metadata),
  ];
}
