import { z } from "zod";

// A job payload carries nothing that grants authority, so every schema is strict and a `role` or workspace field is refused.
const retentionClass = z.string().regex(/^[a-z_.]{1,64}$/);

export const JOB_QUEUES = {
  ensure_partitions: { payload: z.strictObject({}), cron: "17 2 * * *" },
  purge_expired: { payload: z.strictObject({ class: retentionClass }), cron: "41 2 * * *" },
  media_gc: { payload: z.strictObject({}), cron: "11 3 * * *" },
  audit_head_close: { payload: z.strictObject({}), cron: "23 1 * * *" },
  audit_export_sweep: { payload: z.strictObject({}), cron: "37 2 * * *" },
  zone_recompute: { payload: z.strictObject({}), cron: "17 3 * * *" },
  recurrence_expand: { payload: z.strictObject({}), cron: "* * * * *" },
  evergreen_fill: { payload: z.strictObject({}), cron: "* * * * *" },
  // A commit whose event was lost and a fetch past its deadline are found within five minutes.
  import_sweep: { payload: z.strictObject({}), cron: "*/5 * * * *" },
  manifest_fingerprint_recheck: { payload: z.strictObject({}), cron: "*/10 * * * *" },
  // Scheduled only by a worker that was given the egress client the feeds are read with.
  rss_fetch: { payload: z.strictObject({}), cron: "* * * * *" },
  // Scheduled only for the filesystem driver.
  sweep_upload_parts: { payload: z.strictObject({}), cron: "23 3 * * *" },
  credential_refresh: { payload: z.strictObject({}), cron: "* * * * *" },
  channel_check: { payload: z.strictObject({}), cron: "* * * * *" },
  // Domains of a company sign-in are looked at again after 30 days; the daily run takes those that are due.
  sso_domain_reverify: { payload: z.strictObject({}), cron: "43 4 * * *" },
  // Each provider is asked every 15 minutes whether a person it signed in still has access.
  sso_session_sweep: { payload: z.strictObject({}), cron: "*/15 * * * *" },
  // Each run polls every two seconds for under a minute, so a word typed into a chat is seen within seconds.
  connect_challenge_poll: { payload: z.strictObject({}), cron: "* * * * *" },
  // The definer cuts each member's period itself, so a missed minute is caught up by the next run.
  digest: { payload: z.strictObject({}), cron: "* * * * *" },
  // Queued erasures are applied within a minute; the ledger rows that still have no object are written again.
  erasure_apply: { payload: z.strictObject({}), cron: "* * * * *" },
  // A workspace or organization whose 30 days ended is purged; one that waits for work in flight is asked for again.
  purge: { payload: z.strictObject({}), cron: "27 * * * *" },
  export_sweep: { payload: z.strictObject({}), cron: "47 2 * * *" },
} as const;
export type JobQueue = keyof typeof JOB_QUEUES;

// At most one waiting wake-up and no retries: the ledger row is the truth.
export const PROVIDER_QUEUE_OPTIONS = { retryLimit: 0, policy: "short" } as const;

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
  "app.post_versions_autosave",
  "app.posts_discarded",
  "app.operation_attempts",
  "app.usage_reservations",
  "app.provider_quota_ledger",
  "app.rate_buckets",
  "app.worker_heartbeats",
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
