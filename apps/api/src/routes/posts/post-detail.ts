import type { AuthorizedScope } from "@shoutory/core/authz/scope";
import type { TenantTx } from "@shoutory/db/context";
import type { HealthProvider } from "../../channels/health.js";
import { confirmedByPerson, HOLD_REASON, leftByPerson, SENT_BODY, speaks } from "../../posts/page.js";
import {
  type ActionFacts,
  mayResolve,
  providerFactsOf,
  type Resolution,
  resolutionsOf,
  type TargetAction,
  targetActions,
} from "./actions.js";

// The targets of a post as one column of the post's own statement, so the ETag names the state shown. $3 says whether
// the caller may see the evidence line and $4 the attempts: a field the caller may not see is left out, never null.
// A provider's words (the code and the excerpt of an attempt) are never selected.

// Another publish of the part that `mine` sends holds proof of its post, so sending it again would make nothing.
export const partOutElsewhere = (mine: string) => `EXISTS (SELECT 1 FROM app.operations AS o2
    JOIN app.operation_evidence AS e2 ON e2.workspace_id = o2.workspace_id AND e2.operation_id = o2.id
    WHERE o2.workspace_id = ${mine}.workspace_id AND o2.variant_id = ${mine}.variant_id
      AND o2.part_index = ${mine}.part_index AND o2.kind = 'publish' AND o2.id <> ${mine}.id
      AND e2.kind IN ('accepted', 'verified', 'observed') AND e2.outcome_kind IN ('post', 'draft_delivered'))`;

// The time to reconnect the channel `c` has passed and it is still away.
export const CHANNEL_OVER = "c.connection_state <> 'connected' AND c.reconnect_deadline <= now()";

// Who asked for each approval request of the post that is open or waits for changes (`p` is the post row).
export const REQUESTERS_COLUMN = `coalesce((SELECT array_agg(x.requested_by) FROM app.approval_requests AS x
      WHERE x.workspace_id = p.workspace_id AND x.post_id = p.id AND x.state IN ('open', 'changes_requested')),
      '{}') AS requesters`;

// A waiting target that a held workspace already had when it was restored, as app.restore_went_out takes it: it may
// have been sent early after the backup.
const MAY_HAVE_GONE_OUT = `s.restore_held_at IS NULL AND s.published_at IS NULL
    AND s.schedule_state IN ('needs_approval', 'approved', 'scheduled') AND EXISTS (SELECT 1 FROM app.workspaces AS w
      WHERE w.id = s.workspace_id AND s.created_at < w.restore_hold_at)`;

// A scheduled target whose smaller copy will never be made is said on the post, long before its time.
const COPY_FAILED = `s.schedule_state = 'scheduled' AND EXISTS (SELECT 1 FROM app.post_versions AS pv
    CROSS JOIN LATERAL jsonb_path_query(pv.snapshot, '$.resolved.variants[*]') AS r (item)
    CROSS JOIN LATERAL jsonb_each_text(coalesce(r.item -> 'fit', '{}')) AS f (media_id, profile)
    JOIN app.media_derivatives AS d ON d.workspace_id = s.workspace_id AND d.media_id = f.media_id::uuid
      AND d.profile = f.profile AND d.state = 'failed'
    WHERE pv.workspace_id = s.workspace_id AND pv.id = s.frozen_version_id
      AND lower(r.item ->> 'channel_id') = s.channel_id::text AND r.item ->> 'locale' IS NOT DISTINCT FROM s.locale)`;

// The send waits because the network will not take a video from the account now: the newest attempt of the operation
// that speaks for the target said so. The page tells the person what to check there.
const VIDEO_REFUSED = `EXISTS (SELECT 1 FROM (SELECT o.id, o.state FROM app.operations AS o
      WHERE o.workspace_id = s.workspace_id AND o.variant_id = s.id AND ${speaks("o")}
      ORDER BY o.created_at DESC, o.id DESC LIMIT 1) AS latest
    WHERE latest.state IN ('paused', 'retry_wait') AND (SELECT a.provider_code FROM app.operation_attempts AS a
      WHERE a.workspace_id = s.workspace_id AND a.operation_id = latest.id
      ORDER BY a.attempt_no DESC LIMIT 1) = 'video_quota')`;

// A thread's parts with how each stands, the first text being part 0. A send of one text has no list. A part with no
// send is still to come unless the target has ended; one that a client or a restore holds has not.
const THREAD_PARTS = `SELECT jsonb_build_object('parts', jsonb_agg(jsonb_build_object('part_index', n.i, 'state',
      coalesce((SELECT o.state FROM app.operations AS o WHERE o.workspace_id = s.workspace_id AND o.variant_id = s.id
        AND o.kind = 'publish' AND o.part_index = n.i AND ${speaks("o")} ORDER BY o.created_at DESC, o.id DESC LIMIT 1),
      CASE WHEN s.schedule_state IN ('settled', 'draft') AND s.held_at IS NULL AND s.restore_held_at IS NULL
        THEN 'cancelled' ELSE 'pending' END))
      ORDER BY n.i)) AS obj
  FROM app.post_versions AS pv
    CROSS JOIN LATERAL jsonb_array_elements(pv.snapshot -> 'draft' -> 'variants') AS e (element)
    CROSS JOIN LATERAL generate_series(0, jsonb_array_length(e.element -> 'parts')) AS n (i)
  WHERE pv.workspace_id = s.workspace_id AND pv.id = s.frozen_version_id
    AND lower(e.element ->> 'channel_id') = s.channel_id::text AND e.element ->> 'locale' IS NOT DISTINCT FROM s.locale
    AND jsonb_array_length(e.element -> 'parts') > 0
  HAVING count(*) > 0`;

export const TARGETS_COLUMN = `
    coalesce((SELECT jsonb_agg(t.obj ORDER BY t.id) FROM (
      SELECT s.id, jsonb_build_object(
          'variant_id', s.id, 'channel_id', s.channel_id, 'locale', s.locale, 'provider_id', c.provider_id,
          'channel_name', coalesce(c.nickname, c.display_name),
          'schedule_state', s.schedule_state, 'presence', s.presence, 'published_at', s.published_at,
          'due_at', s.due_at, 'due_tz', s.due_tz, 'settings', s.settings,
          'local_due', to_char(s.local_due, 'YYYY-MM-DD"T"HH24:MI'), 'due_disambiguation', s.due_disambiguation,
          'hold_reason', ${HOLD_REASON},
          'unscheduled_change', s.published_at IS NULL AND b.body IS NOT NULL,
          'sent', CASE WHEN b.body IS NOT NULL
            THEN jsonb_build_object('text', b.body -> 'text', 'settings', b.body -> 'settings') END,
          'operation', (SELECT jsonb_build_object('id', o.id, 'kind', o.kind, 'state', o.state, 'effect', o.effect,
              'reason_code', o.reason_code, 'part_index', o.part_index,
              'already_published', ${partOutElsewhere("o")})
              || CASE WHEN ${leftByPerson("o")} THEN jsonb_build_object('left', true) ELSE '{}'::jsonb END
              || CASE WHEN ${CHANNEL_OVER} THEN jsonb_build_object('channel_over', true) ELSE '{}'::jsonb END
            FROM app.operations AS o WHERE o.workspace_id = s.workspace_id AND o.variant_id = s.id AND ${speaks("o")}
            ORDER BY o.created_at DESC, o.id DESC LIMIT 1))
        || CASE WHEN ${MAY_HAVE_GONE_OUT} THEN jsonb_build_object('may_have_gone_out', true) ELSE '{}'::jsonb END
        || CASE WHEN ${COPY_FAILED} THEN jsonb_build_object('copy_failed', true) ELSE '{}'::jsonb END
        || CASE WHEN ${VIDEO_REFUSED} THEN jsonb_build_object('video_refused', true) ELSE '{}'::jsonb END
        || CASE WHEN s.published_at IS NOT NULL AND s.external_id IS NULL
          THEN jsonb_build_object('no_remote_id', true) ELSE '{}'::jsonb END
        -- A person's word that it went out: the time kept is the time of that word, not of the post.
        || CASE WHEN ${confirmedByPerson("s.workspace_id", "s.id")}
          THEN jsonb_build_object('confirmed_by_person', true) ELSE '{}'::jsonb END
        || coalesce((${THREAD_PARTS}), '{}'::jsonb)
        -- A client's hold under a restore's, which the reason above hides; it never leaves the server.
        || CASE WHEN s.restore_held_at IS NOT NULL AND s.held_at IS NOT NULL
          THEN jsonb_build_object('client_held', true) ELSE '{}'::jsonb END
        || CASE WHEN $3::boolean THEN jsonb_build_object('evidence', coalesce((
            SELECT jsonb_agg(jsonb_build_object('kind', e.kind, 'level', e.level, 'outcome_kind', e.outcome_kind,
                'permalink', e.permalink, 'observed_at', e.observed_at) ORDER BY e.observed_at DESC)
            FROM (SELECT x.* FROM app.operation_evidence AS x WHERE x.workspace_id = s.workspace_id AND x.operation_id = (
                SELECT o.id FROM app.operations AS o WHERE o.workspace_id = s.workspace_id AND o.variant_id = s.id
                  AND ${speaks("o")} ORDER BY o.created_at DESC, o.id DESC LIMIT 1)
              ORDER BY x.observed_at DESC LIMIT 5) AS e), '[]'::jsonb))
          ELSE '{}'::jsonb END
        || CASE WHEN $4::boolean THEN jsonb_build_object('attempts', coalesce((
            SELECT jsonb_agg(jsonb_build_object('attempt_no', a.attempt_no, 'step', a.step, 'effect', a.effect,
                'http_status', a.http_status, 'error_class', a.error_class, 'started_at', a.started_at,
                'finished_at', a.finished_at) ORDER BY a.attempt_no DESC)
            FROM (SELECT y.* FROM app.operation_attempts AS y WHERE y.workspace_id = s.workspace_id AND y.operation_id = (
                SELECT o.id FROM app.operations AS o WHERE o.workspace_id = s.workspace_id AND o.variant_id = s.id
                  AND ${speaks("o")} ORDER BY o.created_at DESC, o.id DESC LIMIT 1)
              ORDER BY y.attempt_no DESC LIMIT 10) AS a), '[]'::jsonb))
          ELSE '{}'::jsonb END AS obj
      FROM app.post_variants AS s JOIN app.channels AS c ON c.workspace_id = s.workspace_id AND c.id = s.channel_id
        CROSS JOIN LATERAL (SELECT ${SENT_BODY} AS body OFFSET 0) AS b
      WHERE s.workspace_id = p.workspace_id AND s.post_id = p.id) AS t), '[]'::jsonb) AS targets`;

export interface RawTarget {
  variant_id: string;
  channel_id: string;
  locale: string | null;
  provider_id: string;
  schedule_state: string;
  presence: string;
  published_at: string | null;
  due_at: string | null;
  due_tz: string | null;
  local_due: string | null;
  hold_reason: string | null;
  client_held?: boolean;
  may_have_gone_out?: boolean;
  no_remote_id?: boolean;
  confirmed_by_person?: boolean;
  operation:
    | ({
        state: string;
        kind: string;
        reason_code: string | null;
        effect: string;
        part_index: number;
      } & Record<string, unknown>)
    | null;
  [key: string]: unknown;
}

export interface DetailFacts {
  readonly scope: AuthorizedScope;
  readonly providers: Readonly<Record<string, HealthProvider>>;
  readonly authorId: string | null;
  /** Who asked for each live approval request of the post. */
  readonly requesters: readonly string[];
  /** A signed-in person asks, not an API key or an app. */
  readonly person: boolean;
  readonly now: Date;
}

const manifestOf = (target: RawTarget, facts: DetailFacts) =>
  Object.hasOwn(facts.providers, target.provider_id)
    ? facts.providers[target.provider_id]?.manifest
    : undefined;

/** What the server decides about one target from the facts of the person and the provider. */
export function actionFactsOf(target: RawTarget, facts: DetailFacts): ActionFacts {
  return {
    scheduleState: target.schedule_state,
    presence: target.presence,
    publishedAt: target.published_at === null ? null : new Date(target.published_at),
    hasRemoteId: target.no_remote_id !== true,
    operation: target.operation,
    postAuthorId: facts.authorId,
    principalId: facts.scope.principalId,
    permissions: facts.scope.permissions,
    provider: providerFactsOf(manifestOf(target, facts)),
    requesters: facts.requesters,
    onHold: target.hold_reason === "held_client" || target.client_held === true,
    restoreHeld: target.hold_reason === "held_restore",
    person: facts.person,
    now: facts.now,
  };
}

// What the post's page says of a post that is out, beside what it offers.
const personalFlags = (noId: boolean | undefined, attested: boolean | undefined) => ({
  ...(noId === true ? { no_remote_id: true as const } : {}),
  ...(attested === true ? { confirmed_by_person: true as const } : {}),
});

// The provider id leaves the answer: the screens work from the actions, not from who the provider is.
export function targetsWithActions(
  targets: readonly RawTarget[],
  facts: DetailFacts,
): (Omit<RawTarget, "provider_id" | "operation" | "client_held" | "may_have_gone_out"> & {
  client_held?: true;
  may_have_gone_out?: true;
  no_remote_id?: true;
  confirmed_by_person?: true;
  operation: (NonNullable<RawTarget["operation"]> & { resolutions: Resolution[] }) | null;
  actions: TargetAction[];
  confirms: boolean;
})[] {
  return targets.map((raw) => {
    const { provider_id: _providerId, client_held: clientHeld, may_have_gone_out: early, ...rest } = raw;
    const { no_remote_id: noId, confirmed_by_person: attested, ...target } = rest;
    const answers = facts.person && facts.scope.permissions.has("publish.resolve");
    const actionFacts = actionFactsOf(raw, facts);
    const op = target.operation;
    const operation =
      op === null
        ? null
        : {
            ...op,
            resolutions: resolutionsOf(
              { ...op, schedule_state: raw.schedule_state },
              mayResolve(actionFacts),
            ),
          };
    const manifest = manifestOf(raw, facts);
    return {
      ...target,
      // A restore's hold hides a client's under it; a person is told of both before one press lifts them.
      ...(clientHeld === true && facts.person ? { client_held: true } : {}),
      ...(early === true && answers ? { may_have_gone_out: true } : {}),
      ...(facts.person ? personalFlags(noId, attested) : {}),
      operation,
      actions: targetActions(actionFacts),
      confirms: manifest !== undefined && manifest.readBackMode !== "E",
    };
  });
}

// The operations of the workspace that are waiting for their confirmation read: the candidate with an event still to work.
export async function confirmingOperations(tx: TenantTx, workspaceId: string): Promise<ReadonlySet<unknown>> {
  const { rows } = await tx.query<{ operation_id: string }>(
    "SELECT operation_id FROM app.confirming_operations($1)",
    [workspaceId],
  );
  return new Set(rows.map((row) => row.operation_id));
}

// The post that holds the organization's first confirmed read-back, derived on each read and stored nowhere.
export async function firstConfirmedPost(tx: TenantTx, workspaceId: string): Promise<string | undefined> {
  const { rows } = await tx.query<{ post_id: string }>("SELECT post_id FROM app.first_post_confirmed($1)", [
    workspaceId,
  ]);
  return rows[0]?.post_id;
}
