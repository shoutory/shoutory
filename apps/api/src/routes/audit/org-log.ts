import { type AuditRowFacts, projectAuditRow } from "@shoutory/core/audit/projection";
import { z } from "zod";
import { definerRefusal } from "../../errors/definer-refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { pageAnswer } from "../../http/input.js";
import { logQuery } from "./filters.js";

const params = z.strictObject({ organization_id: z.uuid().transform((id) => id.toLowerCase()) });

interface OrgRow extends AuditRowFacts {
  readonly workspace_id: string | null;
  readonly actor_name: string | null;
  readonly actor_deleted: boolean;
}

// Every workspace of the organization and the rows written for the organization itself, with the filters of a
// workspace's log; the definer answers only an owner or admin of the organization, and a personal organization has none.
export function registerOrgLog(app: App, now: () => number): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/organizations/{organization_id}/audit-logs",
    policy: "session",
    access: "user",
    params,
    query: logQuery,
    handler: ({ c, params: path, query, inUserTx }) =>
      inUserTx(async (tx) => {
        const found = await tx
          .query<OrgRow>("SELECT * FROM app.audit_org_log($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)", [
            path.organization_id,
            query.limit,
            query.cursor ?? null,
            new Date(now()),
            query.actor ?? null,
            query.action ?? null,
            query.resource_kind ?? null,
            query.resource_id ?? null,
            query.from ?? null,
            query.to ?? null,
          ])
          .catch((error: unknown) => {
            throw definerRefusal(error) ?? error;
          });
        const rows = found.rows.map((row) => ({
          ...projectAuditRow(row),
          workspace_id: row.workspace_id,
          actor_name: row.actor_name,
          actor_deleted: row.actor_deleted,
        }));
        return pageAnswer(c, rows, query.limit, "id");
      }),
  });
}
