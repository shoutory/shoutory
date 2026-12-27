import { createHash } from "node:crypto";
import { z } from "zod";

type SqlRun = (text: string, values: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

export const BUCKET_KEY_COLUMNS = {
  app: "provider_id",
  account: "provider_account_id",
  chat: "provider_account_id",
  webhook: "provider_account_id",
  instance: "instance_host",
} as const;
export type BucketKeyName = keyof typeof BUCKET_KEY_COLUMNS;
export const BUCKET_KEY_NAMES = Object.keys(BUCKET_KEY_COLUMNS) as [BucketKeyName, ...BucketKeyName[]];

interface ChannelColumns {
  provider_id: string;
  provider_account_id: string | null;
  instance_host: string | null;
}

// The digest keeps two accounts of one provider, and two limits of one account, in separate buckets.
export function bucketKey(input: {
  limitName: string;
  scope: string;
  keyName: BucketKeyName;
  channel: ChannelColumns;
}): string {
  const column = BUCKET_KEY_COLUMNS[input.keyName];
  const value = column === undefined ? undefined : input.channel[column];
  if (value === undefined || value === null)
    throw new Error(`the channel has no value for the bucket key ${input.keyName}`);
  return createHash("sha256")
    .update([input.channel.provider_id, input.limitName, input.scope, value].join("\0"))
    .digest("hex");
}

const SAFETY_MARGIN_MS = 10_000;
// A call is not started when the lease end the heartbeat last renewed (on the clock of `nowMs`) is under 10 seconds
// away. Once started, the call keeps its own timeout: the heartbeat renews the lease through it, and a heartbeat that
// stops aborts it.
export function callTimeoutMs(input: {
  callTimeoutMs: number;
  leaseEndMs: number;
  nowMs: number;
}): number | null {
  return input.leaseEndMs - input.nowMs <= SAFETY_MARGIN_MS ? null : input.callTimeoutMs;
}

export const publishLeaseSeconds = (lease: { prepare: number; commit: number }): number =>
  Math.max(lease.prepare, lease.commit);

interface ProviderFacts {
  id: string;
  dispatchMarginSeconds: number;
  leaseSeconds: { prepare: number; commit: number; edit?: number | undefined; delete?: number | undefined };
  actionWindows?: { edit?: number | undefined; delete?: number | undefined } | undefined;
  editSettings?: readonly string[] | undefined;
}
export function providersArgument(facts: readonly ProviderFacts[]): Record<string, unknown> {
  return Object.fromEntries(
    facts.map(({ id, dispatchMarginSeconds, leaseSeconds: lease, actionWindows, editSettings }) => [
      id,
      {
        margin_seconds: dispatchMarginSeconds,
        ...(editSettings === undefined ? {} : { edit_settings: editSettings }),
        ...(actionWindows?.edit === undefined ? {} : { edit_window_seconds: actionWindows.edit }),
        ...(actionWindows?.delete === undefined ? {} : { delete_window_seconds: actionWindows.delete }),
        lease_seconds: {
          publish: publishLeaseSeconds(lease),
          ...(lease.edit === undefined ? {} : { edit: lease.edit }),
          ...(lease.delete === undefined ? {} : { delete: lease.delete }),
        },
      },
    ]),
  );
}

interface SweepFacts {
  id: string;
  readBackMode: string;
  maxAttempts: number;
  unverifiedHorizonDays: number;
  live: boolean;
}
// A provider whose API has retired is left out of the due-move sweep, so its `api_sunset` pauses stay and its retry and
// unknown rows wait until a live version is named.
export function sweepArguments(facts: readonly SweepFacts[]): {
  leases: Record<string, unknown>;
  due: Record<string, unknown>;
} {
  return {
    leases: Object.fromEntries(
      facts.map((fact) => [
        fact.id,
        {
          first_backoff_seconds: fact.readBackMode === "E" ? 0 : 60,
          unverified_horizon_days: fact.unverifiedHorizonDays,
        },
      ]),
    ),
    due: Object.fromEntries(
      facts.filter((fact) => fact.live).map((fact) => [fact.id, { max_attempts: fact.maxAttempts }]),
    ),
  };
}

export type PreflightMove =
  | {
      to: "paused";
      reasonCode: "channel_disabled" | "provider_cooldown" | "api_sunset";
      waitSeconds?: number;
    }
  | { to: "retry_wait"; waitSeconds: number }
  | { to: "blocked_reconnect" }
  | { to: "failed" };

// A channel that lost its grant parks the operation until the owner reconnects; only the channel states
// `needs_reconnect`, `disconnected` and `revoked_by_provider` allow that move.
export function rereadOutcome(input: { channelState: string; targetLive: boolean }): PreflightMove | null {
  if (!input.targetLive) return { to: "failed" };
  if (input.channelState === "disabled") return { to: "paused", reasonCode: "channel_disabled" };
  if (input.channelState !== "connected") return { to: "blocked_reconnect" };
  return null;
}

/** Seconds between two posts a channel can keep up: the slowest of the limits a publish turn spends. */
export const lineInterval = (
  limits: readonly { max: number; windowSeconds: number; spentBy: string }[],
): number =>
  Math.max(
    0,
    ...limits.filter((limit) => limit.spentBy === "turn").map((limit) => limit.windowSeconds / limit.max),
  );

/** How long a held-back post waits: one interval behind the last of the line, and never less than its bucket asks. */
export function lineWait(input: {
  bucketWaitSeconds: number;
  lastPlaceInSeconds: number | null;
  intervalSeconds: number;
}): number {
  const { bucketWaitSeconds, lastPlaceInSeconds, intervalSeconds } = input;
  if (lastPlaceInSeconds === null) return bucketWaitSeconds;
  return Math.max(bucketWaitSeconds, lastPlaceInSeconds + intervalSeconds);
}

// The wait is at least a second so a bucket that answers zero never makes the row due at once.
export function denialMove(input: {
  retryAfterSeconds: number;
  retryAfterMaxSeconds: number;
  latenessLeftSeconds: number;
}): PreflightMove {
  const waitSeconds = Math.max(1, input.retryAfterSeconds);
  const fits = waitSeconds <= Math.min(input.retryAfterMaxSeconds, input.latenessLeftSeconds);
  return fits
    ? { to: "retry_wait", waitSeconds }
    : { to: "paused", reasonCode: "provider_cooldown", waitSeconds };
}

export const transitionChangesSchema = z.strictObject({
  reason_code: z.string().optional(),
  next_attempt_at: z.string().optional(),
  next_check_at: z.string().optional(),
  poll_deadline: z.string().optional(),
  processing_deadline: z.string().optional(),
  step_cursor: z.string().optional(),
  provider_refs: z.record(z.string(), z.unknown()).optional(),
  queue: z.string().optional(),
  external_id: z.string().optional(),
  lease_expires_at: z.string().optional(),
  heartbeat_at: z.string().optional(),
  evidence: z.unknown().optional(),
  idempotent_resend: z.boolean().optional(),
  unverified_horizon_days: z.number().int().optional(),
});

export interface TransitionCall {
  workspaceId: string;
  operationId: string;
  token: string | number;
  from: string;
  to: string;
  actor: "W" | "P" | "R";
  changes?: z.input<typeof transitionChangesSchema>;
  attemptInSeconds?: number;
  checkInSeconds?: number;
  processingInSeconds?: number;
}
export type TransitionResult =
  | { outcome: "moved"; fencingToken: string }
  | { outcome: "lost_lease" }
  // A send under the same key was asked for while another send of the part is proven out; nothing was written.
  | { outcome: "already_published" };

export async function transition(run: SqlRun, call: TransitionCall): Promise<TransitionResult> {
  const changes = transitionChangesSchema.parse(call.changes ?? {});
  const { rows } = await run(
    `SELECT * FROM app.operation_transition($1, $2, $3, $4, $5, $6, $7::jsonb
       || CASE WHEN $8::float8 IS NULL THEN '{}'::jsonb
            ELSE jsonb_build_object('next_attempt_at', (clock_timestamp() + make_interval(secs => $8::float8))::text) END
       || CASE WHEN $9::float8 IS NULL THEN '{}'::jsonb
            ELSE jsonb_build_object('next_check_at', (clock_timestamp() + make_interval(secs => $9::float8))::text) END
       || CASE WHEN $10::float8 IS NULL THEN '{}'::jsonb
            ELSE jsonb_build_object('processing_deadline', (clock_timestamp() + make_interval(secs => $10::float8))::text) END)`,
    [
      call.workspaceId,
      call.operationId,
      String(call.token),
      call.from,
      call.to,
      call.actor,
      JSON.stringify(changes),
      call.attemptInSeconds ?? null,
      call.checkInSeconds ?? null,
      call.processingInSeconds ?? null,
    ],
  );
  const row = rows[0];
  if (row?.outcome === "lost_lease") return { outcome: "lost_lease" };
  if (row?.outcome === "already_published") return { outcome: "already_published" };
  if (row?.outcome === "moved") return { outcome: "moved", fencingToken: String(row.fencing_token) };
  throw new Error("operation_transition answered an unknown outcome");
}

const claimRow = z.object({
  id: z.string(),
  workspace_id: z.string(),
  fencing_token: z.union([z.string(), z.number(), z.bigint()]).transform(String),
  lease_expires_at: z.date(),
  kind: z.string(),
  state: z.string(),
});
export type Claim = { id: string; workspaceId: string; fencingToken: string; kind: string; state: string };

export async function claimOperation(run: SqlRun, queue: string, owner: string): Promise<Claim | null> {
  const { rows } = await run("SELECT * FROM app.claim_operations($1, 1, $2)", [queue, owner]);
  if (rows[0] === undefined) return null;
  return claimOf(claimRow.parse(rows[0]));
}

const claimOf = (row: z.infer<typeof claimRow>): Claim => ({
  id: row.id,
  workspaceId: row.workspace_id,
  fencingToken: row.fencing_token,
  kind: row.kind,
  state: row.state,
});

// A kind in `classEKinds` goes to a person at once because its provider cannot read back.
export async function claimReconciles(
  run: SqlRun,
  call: { queue: string; limit: number; owner: string; leaseSeconds: number; classEKinds: readonly string[] },
): Promise<{ leased: Claim[]; claimed: number }> {
  const { rows } = await run("SELECT * FROM app.claim_reconciles($1, $2, $3, $4, $5::text[])", [
    call.queue,
    call.limit,
    call.owner,
    call.leaseSeconds,
    call.classEKinds,
  ]);
  // A row handed to a person has no lease: only the leased rows are parsed and returned, and the count says how many
  // rows the call took, handed or leased.
  return {
    leased: rows
      .filter((row) => row.state === "reconciling")
      .map((row) => claimRow.parse(row))
      .map(claimOf),
    claimed: rows.length,
  };
}

// The poll claim leaves the state as it is and raises the token; a row that is not `processing` is left to its lease.
export async function claimPolls(
  run: SqlRun,
  call: { queue: string; limit: number; owner: string; leaseSeconds: number },
): Promise<Claim[]> {
  const { rows } = await run("SELECT * FROM app.claim_polls($1, $2, $3, $4)", [
    call.queue,
    call.limit,
    call.owner,
    call.leaseSeconds,
  ]);
  return rows.map((row) => claimRow.parse(row)).map(claimOf);
}

/** Keeps what a provider answered to a send whose turn can no longer write it; proof of a post publishes it. */
export async function recordReceipt(
  run: SqlRun,
  call: {
    workspaceId: string;
    operationId: string;
    evidence: { kind: string; level: string; outcome_kind: string | null; refs: object };
  },
): Promise<void> {
  const { kind, level, outcome_kind, refs } = call.evidence;
  await run("SELECT * FROM app.record_evidence($1, $2, $3, $4, $5, $6::jsonb)", [
    call.workspaceId,
    call.operationId,
    kind,
    level,
    outcome_kind,
    JSON.stringify(refs),
  ]);
}

export async function recordAbsent(
  run: SqlRun,
  call: { workspaceId: string; operationId: string; externalId: string },
): Promise<void> {
  await run("SELECT * FROM app.record_evidence($1, $2, 'absent', 'read_back', NULL, $3::jsonb)", [
    call.workspaceId,
    call.operationId,
    JSON.stringify({ source: "adapter", external_id: call.externalId }),
  ]);
}

export async function heartbeat(
  run: SqlRun,
  call: { id: string; token: string; owner: string; extendSeconds: number },
): Promise<"ok" | "lost"> {
  const { rows } = await run("SELECT * FROM app.heartbeat($1, $2, $3, $4)", [
    call.id,
    call.token,
    call.owner,
    call.extendSeconds,
  ]);
  return rows[0]?.outcome === "ok" ? "ok" : "lost";
}

export type AttemptStep = "prepare" | "commit" | "poll" | "read_back";
export type AttemptStart =
  | { outcome: "started"; attemptId: string; attemptNo: number }
  | { outcome: "lost_lease" }
  | { outcome: "quota_denied"; retryAfterSeconds: number }
  // Another send of the part is proven out: nothing was started, and the provider must not be called.
  | { outcome: "already_published" };

// A `commit` start is the effect marker: its transaction must commit before the provider is called.
export async function startAttempt(
  run: SqlRun,
  call: {
    workspaceId: string;
    operationId: string;
    token: string;
    owner: string;
    step: AttemptStep;
    quotas?: Record<string, { capacity: number; window_seconds: number }>;
  },
): Promise<AttemptStart> {
  const { rows } = await run("SELECT * FROM app.operation_attempt_start($1, $2, $3, $4, $5, $6::jsonb)", [
    call.workspaceId,
    call.operationId,
    call.token,
    call.owner,
    call.step,
    JSON.stringify(call.quotas ?? {}),
  ]);
  const row = rows[0];
  if (row?.outcome === "started")
    return { outcome: "started", attemptId: String(row.attempt_id), attemptNo: Number(row.attempt_no) };
  if (row?.outcome === "lost_lease") return { outcome: "lost_lease" };
  if (row?.outcome === "already_published") return { outcome: "already_published" };
  if (row?.outcome === "quota_denied")
    return { outcome: "quota_denied", retryAfterSeconds: Number(row.retry_after_seconds) };
  throw new Error("operation_attempt_start answered an unknown outcome");
}

export interface AttemptResult {
  effect: "none" | "possible" | "confirmed";
  http_status?: number;
  error_class?: string;
  provider_code?: string;
  retry_after_ms?: number;
  response_excerpt?: string;
}

export async function finishAttempt(
  run: SqlRun,
  call: { workspaceId: string; attemptId: string; token: string; result: AttemptResult },
): Promise<"finished" | "lost_lease"> {
  const { rows } = await run("SELECT * FROM app.operation_attempt_finish($1, $2, $3, $4::jsonb)", [
    call.workspaceId,
    call.attemptId,
    call.token,
    JSON.stringify(call.result),
  ]);
  return rows[0]?.outcome === "finished" ? "finished" : "lost_lease";
}

export async function recordProgress(
  run: SqlRun,
  call: {
    workspaceId: string;
    operationId: string;
    token: string;
    cursor?: string;
    refs?: Record<string, unknown>;
    /** On a processing row: the next check is this many seconds ahead and the lease ends. */
    pollInSeconds?: number;
  },
): Promise<"recorded" | "lost_lease"> {
  const { rows } = await run("SELECT * FROM app.operation_record_progress($1, $2, $3, $4, $5::jsonb, $6)", [
    call.workspaceId,
    call.operationId,
    call.token,
    call.cursor ?? null,
    call.refs === undefined ? null : JSON.stringify(call.refs),
    call.pollInSeconds ?? null,
  ]);
  return rows[0]?.outcome === "recorded" ? "recorded" : "lost_lease";
}

export interface BucketAnswer {
  allowed: boolean;
  retryAfterSeconds: number;
}
export async function takeBucket(
  run: SqlRun,
  call: { key: string; scope: string; capacity: number; windowSeconds: number },
): Promise<BucketAnswer> {
  const { rows } = await run("SELECT * FROM app.bucket_take_scoped($1, $2, $3, $4, 1)", [
    call.key,
    call.scope,
    call.capacity,
    call.windowSeconds,
  ]);
  return { allowed: rows[0]?.allowed === true, retryAfterSeconds: Number(rows[0]?.retry_after_seconds ?? 0) };
}
