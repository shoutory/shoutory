import { type AuditRowFacts, projectAuditRow } from "@shoutory/core/audit/projection";
import { isUuid } from "@shoutory/core/audit/signing";
import type { TenantTx } from "@shoutory/db/context";

/**
 * The rows as a reader sees them: the shared projection, plus the current name of each person who acted. A row whose
 * person has been erased is marked deleted; the row itself holds only an opaque id and is never touched.
 */
export async function presentAuditRows(tx: TenantTx, rows: readonly AuditRowFacts[]) {
  const people = [
    ...new Set(rows.filter((r) => r.actor_kind === "user" && isUuid(r.actor_ref)).map((r) => r.actor_ref)),
  ];
  const names = new Map<string, string>();
  if (people.length > 0) {
    const found = await tx.query<{ id: string; name: string }>(
      "SELECT id, name FROM app.audit_actor_labels($1::uuid[])",
      [people],
    );
    for (const row of found.rows) names.set(row.id, row.name);
  }
  return rows.map((row) => ({
    ...projectAuditRow(row),
    actor_name: names.get(row.actor_ref) ?? null,
    actor_deleted: row.actor_kind === "user" && isUuid(row.actor_ref) && !names.has(row.actor_ref),
  }));
}
