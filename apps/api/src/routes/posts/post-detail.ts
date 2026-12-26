import type { AuthorizedScope } from "@shoutory/core/authz/scope";
import type { TenantTx } from "@shoutory/db/context";
import type { HealthProvider } from "../../channels/health.js";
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

// What a channel sends, asked for only where it can differ from the post's present version: each call costs a read of
// the saved versions. A published channel sends what its last confirmed publish or edit carried. `s` is the variant row,
// `p` its post.
export const SENT_BODY = `CASE WHEN CASE WHEN s.published_at IS NULL THEN s.frozen_version_id <> p.current_version_id
      ELSE s.frozen_version_id IS DISTINCT FROM p.current_version_id OR EXISTS (SELECT 1 FROM app.operations AS so
        WHERE so.workspace_id = s.workspace_id AND so.variant_id = s.id AND so.kind IN ('publish', 'edit')
          AND so.state = 'published' AND so.frozen_version_id <> p.current_version_id) END
    THEN app.variant_sent_body(s.workspace_id, s.id) END`;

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
            WHERE hp.workspace_id = s.workspace_id AND hp.id = s.post_id AND hq.paused_at IS NOT NULL)
            THEN 'held_queue_paused'
          WHEN s.schedule_state = 'needs_approval' AND EXISTS (SELECT 1 FROM app.approval_requests AS bx
            WHERE bx.workspace_id = s.workspace_id AND bx.post_id = s.post_id AND bx.kind = 'budget'
              AND bx.state = 'open')
            THEN 'over_budget' END`;

// Why a post's newest request to publish ended without publishing it: sent back or rejected, or nobody left who may
// decide. `p` is the post row.
export const APPROVAL_NOTICE = `(SELECT CASE
        WHEN r.state = 'changes_requested' AND p.status = 'changes_requested' THEN jsonb_build_object(
          'kind', CASE WHEN r.closed_reason = 'rejected' THEN 'rejected' ELSE 'changes_requested' END,
          'request_id', r.id)
        WHEN r.state = 'no_eligible_approver' AND EXISTS (SELECT 1 FROM app.post_variants AS nv
            WHERE nv.workspace_id = p.workspace_id AND nv.post_id = p.id AND nv.schedule_state = 'needs_approval')
          THEN jsonb_build_object('kind', 'no_approver', 'request_id', r.id)
      END
      FROM app.approval_requests AS r
      WHERE r.workspace_id = p.workspace_id AND r.post_id = p.id AND r.kind IN ('publish', 'budget')
      ORDER BY r.created_at DESC, r.id DESC LIMIT 1) AS approval_notice`;

// Who asked for each approval request of the post that is open or waits for changes (`p` is the post row).
export const REQUESTERS_COLUMN = `coalesce((SELECT array_agg(x.requested_by) FROM app.approval_requests AS x
      WHERE x.workspace_id = p.workspace_id AND x.post_id = p.id AND x.state IN ('open', 'changes_requested')),
      '{}') AS requesters`;

// A scheduled target whose smaller copy will never be made is said on the post, long before its time.
const COPY_FAILED = `s.schedule_state = 'scheduled' AND EXISTS (SELECT 1 FROM app.post_versions AS pv
    CROSS JOIN LATERAL jsonb_path_query(pv.snapshot, '$.resolved.variants[*]') AS r (item)
    CROSS JOIN LATERAL jsonb_each_text(coalesce(r.item -> 'fit', '{}')) AS f (media_id, profile)
    JOIN app.media_derivatives AS d ON d.workspace_id = s.workspace_id AND d.media_id = f.media_id::uuid
      AND d.profile = f.profile AND d.state = 'failed'
    WHERE pv.workspace_id = s.workspace_id AND pv.id = s.frozen_version_id
      AND lower(r.item ->> 'channel_id') = s.channel_id::text AND r.item ->> 'locale' IS NOT DISTINCT FROM s.locale)`;

export const TARGETS_COLUMN = `
    coalesce((SELECT jsonb_agg(t.obj ORDER BY t.id) FROM (
      SELECT s.id, jsonb_build_object(
          'variant_id', s.id, 'channel_id', s.channel_id, 'locale', s.locale, 'provider_id', c.provider_id,
          'schedule_state', s.schedule_state, 'presence', s.presence, 'published_at', s.published_at,
          'due_at', s.due_at, 'due_tz', s.due_tz, 'settings', s.settings,
          'local_due', to_char(s.local_due, 'YYYY-MM-DD"T"HH24:MI'), 'due_disambiguation', s.due_disambiguation,
          'hold_reason', ${HOLD_REASON},
          'unscheduled_change', s.published_at IS NULL AND b.body IS NOT NULL,
          'sent', CASE WHEN b.body IS NOT NULL
            THEN jsonb_build_object('text', b.body -> 'text', 'settings', b.body -> 'settings') END,
          'operation', (SELECT jsonb_build_object('id', o.id, 'kind', o.kind, 'state', o.state, 'effect', o.effect,
              'reason_code', o.reason_code, 'part_index', o.part_index)
            FROM app.operations AS o WHERE o.workspace_id = s.workspace_id AND o.variant_id = s.id
            ORDER BY o.created_at DESC, o.id DESC LIMIT 1))
        || CASE WHEN ${COPY_FAILED} THEN jsonb_build_object('copy_failed', true) ELSE '{}'::jsonb END
        -- A client's hold under a restore's, which the reason above hides; it never leaves the server.
        || CASE WHEN s.restore_held_at IS NOT NULL AND s.held_at IS NOT NULL
          THEN jsonb_build_object('client_held', true) ELSE '{}'::jsonb END
        || CASE WHEN $3::boolean THEN jsonb_build_object('evidence', coalesce((
            SELECT jsonb_agg(jsonb_build_object('kind', e.kind, 'level', e.level, 'outcome_kind', e.outcome_kind,
                'permalink', e.permalink, 'observed_at', e.observed_at) ORDER BY e.observed_at DESC)
            FROM (SELECT x.* FROM app.operation_evidence AS x WHERE x.workspace_id = s.workspace_id AND x.operation_id = (
                SELECT o.id FROM app.operations AS o WHERE o.workspace_id = s.workspace_id AND o.variant_id = s.id
                ORDER BY o.created_at DESC, o.id DESC LIMIT 1) ORDER BY x.observed_at DESC LIMIT 5) AS e), '[]'::jsonb))
          ELSE '{}'::jsonb END
        || CASE WHEN $4::boolean THEN jsonb_build_object('attempts', coalesce((
            SELECT jsonb_agg(jsonb_build_object('attempt_no', a.attempt_no, 'step', a.step, 'effect', a.effect,
                'http_status', a.http_status, 'error_class', a.error_class, 'started_at', a.started_at,
                'finished_at', a.finished_at) ORDER BY a.attempt_no DESC)
            FROM (SELECT y.* FROM app.operation_attempts AS y WHERE y.workspace_id = s.workspace_id AND y.operation_id = (
                SELECT o.id FROM app.operations AS o WHERE o.workspace_id = s.workspace_id AND o.variant_id = s.id
                ORDER BY o.created_at DESC, o.id DESC LIMIT 1) ORDER BY y.attempt_no DESC LIMIT 10) AS a), '[]'::jsonb))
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

// The provider id leaves the answer: the screens work from the actions, not from who the provider is.
export function targetsWithActions(
  targets: readonly RawTarget[],
  facts: DetailFacts,
): (Omit<RawTarget, "provider_id" | "operation" | "client_held"> & {
  client_held?: true;
  operation: (NonNullable<RawTarget["operation"]> & { resolutions: Resolution[] }) | null;
  actions: TargetAction[];
  confirms: boolean;
})[] {
  return targets.map((raw) => {
    const { provider_id: _providerId, client_held: clientHeld, ...target } = raw;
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
