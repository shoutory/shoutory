import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import { type App, defineRoute } from "../../http/define-route.js";
import { ACCESS, cursorOf, organizationParams, pageAnswer, pageLimit } from "./paging.js";

// The open approval requests of every client the caller reaches, oldest first. The decision on each stays in its own
// workspace; a row only says whether the caller may make it.
const DUE_TEXT = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2})?$/;
const key = z.strictObject({ created_at: z.string().regex(DUE_TEXT), id: z.uuid() });
const query = z.strictObject({ limit: pageLimit, cursor: cursorOf(key) });

const rowSchema = z.strictObject({
  workspace_id: z.uuid(),
  workspace_name: z.string(),
  workspace_colour: z.string().nullable(),
  request_id: z.uuid(),
  post_id: z.uuid(),
  kind: z.enum(["publish", "edit", "delete"]),
  version_no: z.number().int(),
  created_at: z.date(),
  may_decide: z.boolean(),
  stale: z.boolean(),
  preview: z.string(),
  channels: z.array(z.string()),
  ai_assisted: z.literal(true).optional(),
  created_key: z.string(),
});

interface Open {
  workspace_id: string;
  version_id: string;
  created_key: string;
}

// What a row shows of the frozen content: the first variant's text and the names of the channels.
const CONTENT = `
  SELECT v.workspace_id, v.id, left(v.snapshot -> 'draft' -> 'variants' -> 0 ->> 'text', 140) AS preview,
    (SELECT coalesce(jsonb_agg(c.display_name ORDER BY c.display_name), '[]'::jsonb) FROM app.channels AS c
      WHERE c.workspace_id = v.workspace_id AND c.id IN (SELECT (e ->> 'channel_id')::uuid
        FROM jsonb_array_elements(v.snapshot -> 'draft' -> 'variants') AS e)) AS channels,
    jsonb_path_exists(v.snapshot, '$.draft.variants[*].ai_assisted') AS marked
  FROM unnest($1::uuid[], $2::uuid[]) AS k (ws, version) JOIN app.post_versions AS v
    ON v.workspace_id = k.ws AND v.id = k.version`;

async function openRows(tx: TenantTx, after: unknown, limit: number) {
  const found = await tx.query<Open & Record<string, unknown>>(
    "SELECT o.*, o.created_at::text AS created_key FROM app.approval_open_all($1::jsonb, $2) AS o",
    [after ? JSON.stringify(after) : null, limit],
  );
  const rows = found.rows;
  const names = await tx.query<{ id: string; name: string; colour: string | null }>(
    "SELECT id, name, colour FROM app.workspaces WHERE id = ANY ($1::uuid[])",
    [[...new Set(rows.map((row) => row.workspace_id))]],
  );
  const content = await tx.query<{
    workspace_id: string;
    id: string;
    preview: string | null;
    channels: string[];
    marked: boolean;
  }>(CONTENT, [rows.map((row) => row.workspace_id), rows.map((row) => row.version_id)]);
  const workspace = new Map(names.rows.map((row) => [row.id, row]));
  const shown = new Map(content.rows.map((row) => [`${row.workspace_id}/${row.id}`, row]));
  return rows.map((row) => {
    const seen = shown.get(`${row.workspace_id}/${row.version_id}`);
    const home = workspace.get(row.workspace_id);
    const { version_id: _version, ...rest } = row;
    return rowSchema.parse({
      ...rest,
      workspace_name: home?.name ?? "",
      workspace_colour: home?.colour ?? null,
      preview: seen?.preview ?? "",
      channels: seen?.channels ?? [],
      ...(seen?.marked ? { ai_assisted: true as const } : {}),
    });
  });
}

export function registerApprovals(app: App): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/organizations/{organization_id}/all-clients/approvals",
    policy: "session",
    access: ACCESS,
    params: organizationParams,
    query,
    handler: async ({ c, tx, query: asked }) => {
      const rows = await openRows(tx, asked.cursor, asked.limit + 1);
      return pageAnswer(
        c,
        rows,
        asked.limit,
        (row) => ({ created_at: row.created_key, id: row.request_id }),
        ({ created_key: _key, ...shown }) => shown,
      );
    },
  });
}
