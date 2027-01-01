import type { TenantTx } from "@shoutory/db/context";
import { foldedMatch } from "../http/input.js";

export const LABELS_COLUMN = `coalesce((SELECT jsonb_agg(jsonb_build_object('id', l.id, 'name', l.name, 'colour', l.colour)
      ORDER BY lower(l.name), l.id)
    FROM app.post_labels AS j JOIN app.labels AS l ON l.workspace_id = j.workspace_id AND l.id = j.label_id
    WHERE j.workspace_id = p.workspace_id AND j.post_id = p.id), '[]'::jsonb) AS labels`;

// What a channel sends, asked for only where it can differ from the post's present version: each call costs a read of
// the saved versions. A published channel sends what its last confirmed publish or edit carried. `s` is the variant row,
// `p` its post.
export const SENT_BODY = `CASE WHEN CASE WHEN s.published_at IS NULL THEN s.frozen_version_id <> p.current_version_id
      ELSE s.frozen_version_id IS DISTINCT FROM p.current_version_id OR EXISTS (SELECT 1 FROM app.operations AS so
        WHERE so.workspace_id = s.workspace_id AND so.variant_id = s.id AND so.kind IN ('publish', 'edit')
          AND so.state = 'published' AND so.frozen_version_id <> p.current_version_id) END
    THEN app.variant_sent_body(s.workspace_id, s.id) END`;

// A person dropped `o`: a missed later part they left stays missed and asks nothing more.
export const leftByPerson = (o: string) => `EXISTS (SELECT 1 FROM app.operation_resolutions AS r
    WHERE r.workspace_id = ${o}.workspace_id AND r.operation_id = ${o}.id AND r.kind = 'drop')`;

// Whether the operation `o` may speak for its target or its part, so that a read takes the newest one that may. A send
// stopped because its part is already out never does. Nor does a publish that ended without going out while another
// publish of the part is published.
export const speaks = (o: string) =>
  `(${o}.state, ${o}.reason_code) IS DISTINCT FROM ('cancelled', 'already_published')
    AND NOT (${o}.kind = 'publish' AND ${o}.state IN ('failed', 'missed', 'cancelled', 'superseded_after_unknown_outcome')
      AND EXISTS (SELECT 1 FROM app.operations AS live WHERE live.workspace_id = ${o}.workspace_id
        AND live.variant_id = ${o}.variant_id AND live.kind = 'publish' AND live.part_index = ${o}.part_index
        AND live.state = 'published'))`;

// Whether a person's word is what says the variant went out: the time then kept is the time of that word.
export const confirmedByPerson = (workspace: string, variant: string) =>
  `EXISTS (SELECT 1 FROM app.operations AS o JOIN app.operation_evidence AS e
      ON e.workspace_id = o.workspace_id AND e.operation_id = o.id
    WHERE o.workspace_id = ${workspace} AND o.variant_id = ${variant} AND o.kind = 'publish'
      AND o.state = 'published' AND o.part_index = 0 AND e.kind = 'human_confirmed' AND e.outcome_kind = 'post')`;

const DRAFT_TEXT = `(SELECT v.snapshot -> 'draft' -> 'variants' -> 0 ->> 'text' FROM app.post_versions AS v
      WHERE v.workspace_id = p.workspace_id AND v.id = p.current_version_id)`;

// What one channel sends or has sent, at the posts list's bound. `s` is the variant row, `p` its post.
export const VARIANT_TEXT = `left(coalesce(${SENT_BODY} ->> 'text', s.text), 140)`;

// The text that goes out for a post, whole: what the first channel that differs from the draft sends, else the draft's.
// `p` is the post row. The posts list reads the same two halves beside its targets.
export const POST_TEXT = `coalesce((SELECT b.body ->> 'text' FROM app.post_variants AS s
      CROSS JOIN LATERAL (SELECT ${SENT_BODY} AS body OFFSET 0) AS b
    WHERE s.workspace_id = p.workspace_id AND s.post_id = p.id AND b.body IS NOT NULL ORDER BY s.id LIMIT 1),
    ${DRAFT_TEXT})`;

// Whether the frozen version names a file, so that a post of text is spared the reading of its media. It looks where
// media_held and variant_held look, resolved.media and each fit: a version naming neither can be held by neither.
const NAMES_FILE = `(SELECT jsonb_path_exists(n.snapshot,
        '$.resolved ? (exists(@.media.keyvalue()) || exists(@.variants[*].fit.keyvalue()))')
      FROM app.post_versions AS n WHERE n.workspace_id = s.workspace_id AND n.id = s.frozen_version_id)`;

// The one reading of why a target waits: a restore's hold or a client's, which a draft can carry too, or what stops a
// scheduled one. `s` is the variant row.
export const HOLD_REASON = `CASE WHEN s.restore_held_at IS NOT NULL THEN 'held_restore'
          WHEN s.held_at IS NOT NULL THEN 'held_client'
          WHEN s.schedule_state = 'scheduled' AND ${NAMES_FILE}
              AND app.variant_held(s.workspace_id, s.id, s.frozen_version_id)
            THEN 'held_media'
          WHEN s.schedule_state = 'scheduled' AND EXISTS (SELECT 1 FROM app.posts AS hp
              JOIN app.queues AS hq ON hq.workspace_id = hp.workspace_id AND hq.id = hp.queue_id
            WHERE hp.workspace_id = s.workspace_id AND hp.id = s.post_id AND hq.paused_at IS NOT NULL
              AND hp.queue_slot_at IS NOT DISTINCT FROM s.due_at)
            THEN 'held_queue_paused'
          WHEN s.schedule_state = 'needs_approval' AND EXISTS (SELECT 1 FROM app.approval_requests AS bx
            WHERE bx.workspace_id = s.workspace_id AND bx.post_id = s.post_id AND bx.kind = 'budget'
              AND bx.state = 'open')
            THEN 'over_budget' END`;

// Whether an edit or a delete of the post has gone through since the request `r` was made.
export const CHANGED_SINCE = `EXISTS (SELECT 1 FROM app.post_variants AS ev
          JOIN app.operations AS eo ON eo.workspace_id = ev.workspace_id AND eo.variant_id = ev.id
        WHERE ev.workspace_id = r.workspace_id AND ev.post_id = r.post_id AND eo.kind IN ('edit', 'delete')
          AND eo.state = 'published' AND eo.created_at > r.created_at)`;

// Why a post's newest request to publish ended without publishing it: sent back or rejected, or nobody left who may
// decide. Else: its newest request of all was to edit or delete, nobody may decide it, and no change has gone through
// since. `p` is the post row.
export const APPROVAL_NOTICE = `coalesce((SELECT CASE
        WHEN r.state = 'changes_requested' AND p.status = 'changes_requested' THEN jsonb_build_object(
          'kind', CASE WHEN r.closed_reason = 'rejected' THEN 'rejected' ELSE 'changes_requested' END,
          'request_id', r.id)
        WHEN r.state = 'no_eligible_approver' AND EXISTS (SELECT 1 FROM app.post_variants AS nv
            WHERE nv.workspace_id = p.workspace_id AND nv.post_id = p.id AND nv.schedule_state = 'needs_approval')
          THEN jsonb_build_object('kind', 'no_approver', 'request_id', r.id)
      END
      FROM app.approval_requests AS r
      WHERE r.workspace_id = p.workspace_id AND r.post_id = p.id AND r.kind IN ('publish', 'budget')
      ORDER BY r.created_at DESC, r.id DESC LIMIT 1),
    (SELECT CASE WHEN r.state = 'no_eligible_approver' AND r.kind IN ('edit', 'delete') AND NOT ${CHANGED_SINCE}
          THEN jsonb_build_object('kind', 'no_approver', 'request_id', r.id) END
      FROM app.approval_requests AS r
      WHERE r.workspace_id = p.workspace_id AND r.post_id = p.id
      ORDER BY r.created_at DESC, r.id DESC LIMIT 1)) AS approval_notice`;

// The name a channel is shown by, the name alone, for whoever reads the post. `s` is the variant row.
const CHANNEL_NAME = `(SELECT coalesce(n.nickname, n.display_name) FROM app.channels AS n
          WHERE n.workspace_id = s.workspace_id AND n.id = s.channel_id)`;

// Which posts a filter of the list takes: `$1` is the workspace, and from `first` on come the statuses, the labels, the
// campaigns, the searched words and the change since. `p` is the post row.
export const matching = (first: number) => {
  const [statuses, labels, campaigns, words, since] = [0, 1, 2, 3, 4].map((at) => `$${first + at}`);
  return `p.workspace_id = $1 AND p.deleted_at IS NULL AND (${statuses}::text[] IS NULL OR p.status = ANY (${statuses}))
    AND (${labels}::uuid[] IS NULL OR EXISTS (SELECT 1 FROM app.post_labels AS j
      WHERE j.workspace_id = p.workspace_id AND j.post_id = p.id AND j.label_id = ANY (${labels})))
    AND (${campaigns}::uuid[] IS NULL OR p.campaign_id = ANY (${campaigns}))
    AND (${words}::text IS NULL OR EXISTS (SELECT 1 FROM app.post_variants AS m
      WHERE m.workspace_id = p.workspace_id AND m.post_id = p.id AND ${foldedMatch(words as string, "m.search_text")}))
    AND (${since}::timestamptz IS NULL OR p.updated_at > ${since})`;
};

// One row per post: the excerpt comes from the current version's draft, and a target carries only its schedule facts,
// the held reason and the state of its latest operation, never an operation's code or a provider's words. The cursor is a
// post id resolved to its position, so a foreign or unknown id resolves to nothing and the page is empty.
const LIST_POSTS = `
  SELECT p.id, p.status, p.author_kind, p.author_id, p.updated_at, p.current_version_id,
    left(coalesce(t.sent_text, ${DRAFT_TEXT}), 140) AS excerpt,
    -- Whose words the excerpt is, told only where the channels' texts differ.
    CASE WHEN (SELECT count(DISTINCT e.item ->> 'text') FROM app.post_versions AS v
        CROSS JOIN LATERAL jsonb_array_elements(v.snapshot -> 'draft' -> 'variants') AS e (item)
        WHERE v.workspace_id = p.workspace_id AND v.id = p.current_version_id) > 1
      THEN coalesce(t.sent_channel, (SELECT v.snapshot #>> '{draft,variants,0,channel_id}' FROM app.post_versions AS v
        WHERE v.workspace_id = p.workspace_id AND v.id = p.current_version_id)) END AS excerpt_channel_id,
    -- Asked of the latest send only, whose time the row shows.
    ${confirmedByPerson("p.workspace_id", "t.latest_out")} AS confirmed_by_person,
    t.targets, t.published_count, t.target_count, ${LABELS_COLUMN}, ${APPROVAL_NOTICE}
  FROM app.posts AS p
  LEFT JOIN app.posts AS c ON c.workspace_id = $1 AND c.id = $3
  CROSS JOIN LATERAL (
    SELECT coalesce(jsonb_agg(jsonb_build_object(
        'variant_id', s.id, 'channel_id', s.channel_id, 'locale', s.locale, 'schedule_state', s.schedule_state,
        'channel_name', ${CHANNEL_NAME},
        'due_at', s.due_at,
        'due_tz', s.due_tz, 'local_due', to_char(s.local_due, 'YYYY-MM-DD"T"HH24:MI'),
        'due_disambiguation', s.due_disambiguation, 'published_at', s.published_at, 'presence', s.presence, 'hold_reason', ${HOLD_REASON},
        'unscheduled_change', s.published_at IS NULL AND b.body IS NOT NULL,
        'operation_state', (SELECT o.state FROM app.operations AS o
          WHERE o.workspace_id = s.workspace_id AND o.variant_id = s.id AND ${speaks("o")}
          ORDER BY o.created_at DESC, o.id DESC LIMIT 1),
        'operation_kind', (SELECT o.kind FROM app.operations AS o
          WHERE o.workspace_id = s.workspace_id AND o.variant_id = s.id AND ${speaks("o")}
          ORDER BY o.created_at DESC, o.id DESC LIMIT 1))
      ORDER BY s.id), '[]'::jsonb) AS targets,
      count(*)::int AS target_count, count(s.published_at)::int AS published_count,
      (array_agg(b.body ->> 'text' ORDER BY s.id) FILTER (WHERE b.body IS NOT NULL))[1] AS sent_text,
      (array_agg(s.channel_id::text ORDER BY s.id) FILTER (WHERE b.body IS NOT NULL))[1] AS sent_channel,
      (array_agg(s.id ORDER BY s.published_at DESC, s.id) FILTER (WHERE s.published_at IS NOT NULL))[1] AS latest_out
    FROM app.post_variants AS s
      CROSS JOIN LATERAL (SELECT ${SENT_BODY} AS body OFFSET 0) AS b
    WHERE s.workspace_id = p.workspace_id AND s.post_id = p.id) AS t
  WHERE ${matching(4)}
    AND ($3::uuid IS NULL OR (p.updated_at <= c.updated_at AND (p.updated_at < c.updated_at OR p.id < c.id)))
  ORDER BY p.updated_at DESC, p.id DESC
  LIMIT $2`;

interface PostsPage {
  readonly limit: number;
  readonly cursor?: string | undefined;
  /** The statuses a post may have, or all of them when absent: one list read for the posts list and the board. */
  readonly statuses?: readonly string[] | undefined;
  readonly labels?: string[] | undefined;
  readonly campaigns?: string[] | undefined;
  readonly q?: string | undefined;
  readonly changed_since?: string | undefined;
}

export async function readPostsPage(tx: TenantTx, workspace: string, page: PostsPage) {
  const found = await tx.query(LIST_POSTS, [
    workspace,
    page.limit,
    page.cursor ?? null,
    page.statuses ?? null,
    page.labels ?? null,
    page.campaigns ?? null,
    page.q ?? null,
    page.changed_since ?? null,
  ]);
  return found.rows;
}
