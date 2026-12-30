import type { TenantTx } from "@shoutory/db/context";
import { matching } from "./page.js";

// The variant a channel sends or has sent: a published one carries its last confirmed publish or edit, a scheduled one
// its frozen version, a draft the post's present version. `s` is the variant row, `l` its post.
const GOES_OUT = `CASE WHEN s.published_at IS NOT NULL
    THEN coalesce((SELECT o.frozen_version_id FROM app.operations AS o
        WHERE o.workspace_id = s.workspace_id AND o.variant_id = s.id AND o.kind IN ('publish', 'edit')
          AND o.state = 'published' ORDER BY o.created_at DESC, o.id DESC LIMIT 1), s.frozen_version_id,
      l.current_version_id)
    WHEN s.schedule_state = 'draft' THEN l.current_version_id
    ELSE coalesce(s.frozen_version_id, l.current_version_id) END`;

// The wall-clock time a channel's row carries: none for a draft; for what was published at once, when it went out, in
// the workspace's zone ($8). Else the time it was given.
const AT_ONCE = "(s.publish_now AND s.published_at IS NOT NULL)";
const WHEN = `CASE WHEN ${AT_ONCE} THEN s.published_at AT TIME ZONE $8
    WHEN s.published_at IS NULL AND s.schedule_state = 'draft' THEN NULL
    ELSE coalesce(s.local_due, s.published_at AT TIME ZONE $8) END`;
const ZONE = `CASE WHEN ${AT_ONCE} OR s.local_due IS NULL THEN $8 ELSE s.due_tz END`;

// Channels of one post that agree in the content and the time are one row. The posts are bounded first, and a row more
// than the file may hold is asked for, so that one too many is seen.
const ROWS = `
  WITH listed AS (SELECT p.id, p.workspace_id, p.updated_at, p.current_version_id, p.campaign_id
      FROM app.posts AS p WHERE ${matching(3)}
      ORDER BY p.updated_at DESC, p.id DESC LIMIT $2),
  sent AS (SELECT l.id AS post_id, l.updated_at, s.channel_id, s.locale, ${WHEN} AS due,
      CASE WHEN s.published_at IS NULL AND s.schedule_state = 'draft' THEN NULL ELSE ${ZONE} END AS zone,
      CASE WHEN NOT s.publish_now THEN s.due_disambiguation END AS fold,
      (SELECT e.value - 'channel_id' - 'locale' FROM app.post_versions AS v
          CROSS JOIN LATERAL jsonb_array_elements(v.snapshot -> 'draft' -> 'variants') AS e (value)
        WHERE v.workspace_id = l.workspace_id AND v.id = x.version_id
          AND lower(e.value ->> 'channel_id') = s.channel_id::text
          AND e.value ->> 'locale' IS NOT DISTINCT FROM s.locale LIMIT 1) AS element
    FROM listed AS l
    JOIN app.post_variants AS s ON s.workspace_id = l.workspace_id AND s.post_id = l.id
    -- Worked out apart: with a subquery inside the comparison, row security keeps it off the version's key.
    CROSS JOIN LATERAL (SELECT ${GOES_OUT} AS version_id OFFSET 0) AS x),
  -- The file holds no AI mark, so the mark does not part two channels; a row only says that one had it.
  grouped AS (SELECT post_id, updated_at, due, zone, fold, element - 'ai_assisted' AS body,
      array_agg(DISTINCT channel_id ORDER BY channel_id) AS channels, bool_or(locale IS NOT NULL) AS localised,
      bool_or(element ? 'ai_assisted') AS marked
    FROM sent WHERE element IS NOT NULL
    GROUP BY post_id, updated_at, due, zone, fold, element - 'ai_assisted'
    ORDER BY updated_at DESC, post_id, channels LIMIT $2)
  SELECT g.post_id, g.channels, g.localised, g.marked, g.body, g.fold, g.zone,
    to_char(g.due, 'YYYY-MM-DD') AS local_date, to_char(g.due, 'HH24:MI') AS local_time,
    (SELECT c.name FROM app.campaigns AS c WHERE c.workspace_id = $1 AND c.id = l.campaign_id) AS campaign,
    ARRAY(SELECT b.name FROM app.post_labels AS j
      JOIN app.labels AS b ON b.workspace_id = j.workspace_id AND b.id = j.label_id
      WHERE j.workspace_id = $1 AND j.post_id = g.post_id ORDER BY lower(b.name), b.id) AS labels,
    (SELECT count(*)::int FROM listed) AS posts
  FROM grouped AS g JOIN listed AS l ON l.id = g.post_id
  ORDER BY g.updated_at DESC, g.post_id, g.channels`;

export interface ExportRow {
  post_id: string;
  channels: string[];
  localised: boolean;
  marked: boolean;
  body: unknown;
  fold: string | null;
  zone: string | null;
  local_date: string | null;
  local_time: string | null;
  campaign: string | null;
  labels: string[];
  posts: number;
}

export interface ExportFilter {
  readonly statuses?: readonly string[] | undefined;
  readonly labels?: string[] | undefined;
  readonly campaigns?: string[] | undefined;
  readonly q?: string | undefined;
}

export async function readExportRows(
  tx: TenantTx,
  workspaceId: string,
  filter: ExportFilter,
  bound: { rows: number; zone: string },
): Promise<ExportRow[]> {
  const found = await tx.query<ExportRow>(ROWS, [
    workspaceId,
    bound.rows,
    filter.statuses ?? null,
    filter.labels ?? null,
    filter.campaigns ?? null,
    filter.q ?? null,
    // The list's "changed since" has no place here: the export is of what the list shows.
    null,
    bound.zone,
  ]);
  return found.rows;
}
