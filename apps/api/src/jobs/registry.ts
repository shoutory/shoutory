import { z } from "zod";

// A job payload carries nothing that grants authority, so every schema is strict and a `role` or workspace field is
// refused. A housekeeping queue is upkeep or a purge: its job may wait without the queue being behind.
export const JOB_QUEUES = {
  ensure_partitions: { payload: z.strictObject({}), cron: "17 * * * *", housekeeping: true },
  // One run goes over every retention class.
  purge_expired: { payload: z.strictObject({}), cron: "41 2 * * *", housekeeping: true },
  media_gc: { payload: z.strictObject({}), cron: "11 3 * * *", housekeeping: true },
  audit_head_close: { payload: z.strictObject({}), cron: "23 1 * * *", housekeeping: true },
  audit_export_sweep: { payload: z.strictObject({}), cron: "37 2 * * *", housekeeping: true },
  zone_recompute: { payload: z.strictObject({}), cron: "17 3 * * *", housekeeping: true },
  recurrence_expand: { payload: z.strictObject({}), cron: "* * * * *", housekeeping: false },
  evergreen_fill: { payload: z.strictObject({}), cron: "* * * * *", housekeeping: false },
  // A commit whose event was lost and a fetch past its deadline are found within five minutes.
  import_sweep: { payload: z.strictObject({}), cron: "*/5 * * * *", housekeeping: false },
  manifest_fingerprint_recheck: { payload: z.strictObject({}), cron: "*/10 * * * *", housekeeping: false },
  // Scheduled only by a worker that was given the egress client the feeds are read with.
  rss_fetch: { payload: z.strictObject({}), cron: "* * * * *", housekeeping: false },
  // Scheduled only for the filesystem driver.
  sweep_upload_parts: { payload: z.strictObject({}), cron: "23 3 * * *", housekeeping: true },
  credential_refresh: { payload: z.strictObject({}), cron: "* * * * *", housekeeping: false },
  channel_check: { payload: z.strictObject({}), cron: "* * * * *", housekeeping: false },
  // Domains of a company sign-in are looked at again after 30 days; the daily run takes those that are due.
  sso_domain_reverify: { payload: z.strictObject({}), cron: "43 4 * * *", housekeeping: true },
  // Each provider is asked every 15 minutes whether a person it signed in still has access.
  sso_session_sweep: { payload: z.strictObject({}), cron: "*/15 * * * *", housekeeping: false },
  // Each run polls every two seconds for under a minute, so a word typed into a chat is seen within seconds.
  connect_challenge_poll: { payload: z.strictObject({}), cron: "* * * * *", housekeeping: false },
  // The definer cuts each member's period itself, so a missed minute is caught up by the next run.
  digest: { payload: z.strictObject({}), cron: "* * * * *", housekeeping: false },
  // Queued erasures are applied within a minute; the ledger rows that still have no object are written again.
  erasure_apply: { payload: z.strictObject({}), cron: "* * * * *", housekeeping: false },
  ai_call_sweep: { payload: z.strictObject({}), cron: "* * * * *", housekeeping: false },
  // A workspace or organization whose 30 days ended is purged; one that waits for work in flight is asked for again.
  purge: { payload: z.strictObject({}), cron: "27 * * * *", housekeeping: true },
  export_sweep: { payload: z.strictObject({}), cron: "47 2 * * *", housekeeping: true },
} as const;
export type JobQueue = keyof typeof JOB_QUEUES;

export const HOUSEKEEPING_QUEUES: readonly string[] = Object.entries(JOB_QUEUES)
  .filter(([, queue]) => queue.housekeeping)
  .map(([name]) => name);

// At most one waiting wake-up and no retries: the ledger row is the truth.
export const PROVIDER_QUEUE_OPTIONS = { retryLimit: 0, policy: "short" } as const;

// A wake-up of admission at a named moment, with the options of a provider queue.
export const ADMIT_QUEUE = "admit_due";

// Their purge takes the maintenance lock; a window class's does not.
export const PARTITION_CLASSES = [
  "audit_logs",
  "outbox",
  "api_request_log",
  "api_request_log_instance",
  "webhook_deliveries",
] as const;

export const RETENTION_CLASSES = [
  "audit_logs",
  "outbox",
  "api_request_log",
  "api_request_log_instance",
  "webhook_deliveries",
  "email_outbox",
  "auth.session",
  "auth.verification",
  "app.session_step_ups",
  "app.post_undo",
  "app.admin_links",
  "app.invitations",
  "app.organization_invitations",
  "app.oauth_flows",
  "app.oauth_workspace_grants",
  "auth.oauth_access_token",
  "auth.oauth_refresh_token",
  "auth.device_code",
  "auth.oauth_client_never_granted",
  "auth.oauth_client_ended",
  "app.provider_instance_apps",
  "app.connect_challenges",
  "app.media_uploads",
  "app.media_upload_links",
  "app.idempotency_keys",
  "app.api_keys",
  "app.agent_budget_counters",
  "app.ai_calls",
  "app.ai_generations",
  "app.ai_workspace_counters",
  "app.post_versions_autosave",
  "app.posts_discarded",
  "app.operation_attempts",
  "app.usage_reservations",
  "app.provider_quota_ledger",
  "app.rate_buckets",
  "app.worker_heartbeats",
  "app.copy_minutes",
  "app.notifications",
  "app.notification_deliveries",
  "app.digest_runs",
  "app.import_jobs",
  "app.rss_items",
  "app.mention_cache",
  "app.portal_decision_ips",
  "app.share_links",
  "auth.user_unverified",
] as const;

export function parseJobPayload<Q extends JobQueue>(
  queue: Q,
  data: unknown,
): z.output<(typeof JOB_QUEUES)[Q]["payload"]> {
  return JOB_QUEUES[queue].payload.parse(data) as z.output<(typeof JOB_QUEUES)[Q]["payload"]>;
}
