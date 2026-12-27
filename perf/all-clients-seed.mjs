// The statement that fills one workspace for `perf/all-clients.mjs`: 200 posts with a variant across eight statuses, 5
// channels and 5 open approval requests, planted by one statement as the database superuser.
export const POSTS = 200;
export const TABLES = [
  "posts",
  "post_versions",
  "post_variants",
  "channels",
  "channel_credentials",
  "approval_requests",
];
const AUTHOR = "0190a000-0000-7000-8000-00000000a001";
const STATUSES =
  "ARRAY['draft','scheduled','in_review','published','needs_attention','partially_published','failed','missed']";
const BYTES = "decode(repeat('01', 16), 'hex')";

// Channels 1 and 2 wait for a reconnect; 3 is connected with a token ending in two days and no refresh token, 4 in three
// days with one, 5 in sixty. Every eighth post is in review, and the first five of those hold an open request whose only
// approver is the workspace's owner, so that owner may decide it. Those requests need an active approval policy, which has
// no steps and covers every post of the workspace: moving a post then asks for a confirmation and publishing one answers
// 500, as the API cannot plan the approval. With `policy: false` the workspace gets no policy and no request, for the
// workspaces whose posts are moved or published through the API.
export const seedOne = (ws, posts = POSTS, { policy = true } = {}) => `
WITH owner AS (
  SELECT m.user_id FROM app.workspace_members AS m
  JOIN app.roles AS r ON r.id = m.role_id AND r.workspace_id IS NULL AND r.key = 'owner'
  WHERE m.workspace_id = '${ws}' LIMIT 1),
${
  policy
    ? `pol AS (INSERT INTO app.approval_policies (workspace_id) VALUES ('${ws}') RETURNING id),`
    : "pol AS (SELECT NULL::uuid AS id WHERE false),"
}
ch AS (
  INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name,
    connection_state, health)
  SELECT '${ws}', 'fixture-oauth', 'profile', 'perf-account-' || g, 'perf channel ' || g,
    CASE WHEN g <= 2 THEN 'needs_reconnect' ELSE 'connected' END,
    CASE g WHEN 3 THEN 'degraded' ELSE 'ok' END
  FROM generate_series(1, 5) AS g RETURNING id, provider_account_id),
numbered AS (SELECT id, right(provider_account_id, 1)::integer AS n FROM ch),
cred AS (
  INSERT INTO app.channel_credentials (workspace_id, channel_id, generation, kind, format_version, key_id, iv, ciphertext,
    auth_tag, wrap_iv, wrap_tag, wrapped_dek, access_expires_at, refresh_token_digest)
  SELECT '${ws}', id, 1, 'channel_token', 1, 'k1', ${BYTES}, ${BYTES}, ${BYTES}, ${BYTES}, ${BYTES}, ${BYTES},
    now() + CASE n WHEN 3 THEN interval '2 days' WHEN 4 THEN interval '3 days' ELSE interval '60 days' END,
    CASE WHEN n >= 4 THEN 'digest-perf-' || n END
  FROM numbered WHERE n >= 3 RETURNING 1),
made AS MATERIALIZED (
  SELECT g, uuidv7() AS id, uuidv7() AS version_id, uuidv7() AS variant_id, (${STATUSES})[g % 8 + 1] AS status,
    (SELECT id FROM numbered WHERE n = g % 5 + 1) AS channel_id,
    now() + (CASE WHEN (${STATUSES})[g % 8 + 1] IN ('scheduled', 'in_review') THEN g ELSE -g END) * interval '1 hour' AS due
  FROM generate_series(1, ${posts}) AS g),
p AS (
  INSERT INTO app.posts (id, workspace_id, author_kind, author_id, status, current_version_id, published_at, targets_total)
  SELECT id, '${ws}', 'user', '${AUTHOR}', status, version_id, CASE WHEN status = 'published' THEN due END, 1 FROM made
  RETURNING id),
v AS (
  INSERT INTO app.post_versions (id, workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
  SELECT version_id, '${ws}', id, 1, 'scheduled',
    jsonb_build_object('draft', jsonb_build_object('variants', jsonb_build_array(
      jsonb_build_object('channel_id', channel_id, 'text', 'Perf post ' || g)))),
    sha256(convert_to('perf ' || id::text, 'UTF8')), '${AUTHOR}' FROM made RETURNING id),
x AS (
  INSERT INTO app.post_variants (id, workspace_id, post_id, channel_id, schedule_state, local_due, due_tz, due_at,
    frozen_version_id, published_at, notice_next_at, "text")
  SELECT variant_id, '${ws}', id, channel_id,
    CASE status WHEN 'draft' THEN 'draft' WHEN 'scheduled' THEN 'scheduled' WHEN 'in_review' THEN 'needs_approval'
      ELSE 'settled' END,
    CASE WHEN status <> 'draft' THEN due AT TIME ZONE 'UTC' END, CASE WHEN status <> 'draft' THEN 'UTC' END,
    CASE WHEN status <> 'draft' THEN due END, CASE WHEN status <> 'draft' THEN version_id END,
    CASE WHEN status = 'published' THEN due END,
    -- Its author is told below, so a look has nothing to do for it, in the copies of a seeded volume too.
    CASE WHEN status = 'published' THEN 'infinity'::timestamptz END, 'Perf post ' || g
  FROM made RETURNING id),
told AS (
  INSERT INTO app.notifications (workspace_id, user_id, kind, subject_id, level)
  SELECT '${ws}', owner.user_id, 'post_published', made.id, 'd' || extract(epoch FROM made.due)::bigint
  FROM made CROSS JOIN owner WHERE made.status = 'published' RETURNING 1),
a AS (
  INSERT INTO app.approval_requests (workspace_id, post_id, version_id, kind, policy_id, policy_version, step_plan, state,
    variant_fingerprints, requested_by, created_at)
  SELECT '${ws}', id, version_id, 'publish', (SELECT id FROM pol), 1,
    jsonb_build_array(jsonb_build_object('step_no', 1, 'kind', 'members', 'min_approvals', 1,
      'approvers', jsonb_build_array((SELECT user_id FROM owner)))),
    'open', jsonb_build_object(variant_id::text, 'perf-fingerprint'), '${AUTHOR}', now() - g * interval '1 minute'
  FROM made WHERE status = 'in_review' AND ${policy} ORDER BY g LIMIT 5 RETURNING 1)
SELECT 1;`;
