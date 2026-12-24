import { randomUUID } from "node:crypto";
import type { ProviderLimits } from "@shoutory/core/evergreen/pick";
import type { StorageDriver } from "@shoutory/core/storage";
import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import { builtInManifests } from "@shoutory/provider-registry";
import type { AdapterContext, AdapterMap } from "@shoutory/provider-sdk/adapter";
import type { OperatorPolicy } from "@shoutory/provider-sdk/egress/policy";
import type { Manifest } from "@shoutory/provider-sdk/manifest";
import { createRegistry, type Registry } from "@shoutory/provider-sdk/registry";
import { snapshotOf } from "@shoutory/provider-sdk/snapshot";
import type { PgBoss } from "pg-boss";
import {
  type ChannelProvider,
  type CredentialService,
  channelProvidersOf,
  createCredentialService,
  sweepCredentials,
} from "../channels/credentials.js";
import { createHealthChecker } from "../channels/health.js";
import { providerLimits } from "../evergreen/facts.js";
import type { FeedFetch } from "../feeds/read.js";
import type { Logger } from "../logging/logger.js";
import type { TargetFetchFor } from "../notify/targets/send.js";
import type { ImportFetch } from "../routes/media/import.js";
import { STOP_WAIT_MS } from "../shutdown.js";
import type { WebhookEgress } from "../webhooks/address.js";
import { accessLedgerHandler } from "./access-ledger.js";
import { auditExportHandler, sweepAuditExports } from "./audit-export.js";
import { type CloseDeps, closeAuditHeads } from "./audit-head-close.js";
import { createBoss } from "./boss.js";
import { checkDueChannels } from "./channel-checks.js";
import { confirmationHandler } from "./confirmation-read-back.js";
import { type ChallengePollDeps, runChallengePoll } from "./connect-challenge.js";
import { runDigests } from "./digest.js";
import { ledgerHandler, runErasures, sweepLedger } from "./erasure.js";
import { fillPools } from "./evergreen-fill.js";
import { exportHandler, runExportSweep } from "./export.js";
import { importCommitHandler } from "./import/commit.js";
import { importFetchHandler } from "./import/fetch.js";
import { importValidateHandler } from "./import/validate.js";
import { refuseEgress } from "./ledger/held.js";
import { subscribePublish } from "./ledger/subscribe.js";
import { createLedgerTick } from "./ledger/tick.js";
import { createMailSender, type MailSenderOptions } from "./mail-sender.js";
import { ensurePartitions, sweepImports, sweepUploadParts } from "./maintenance.js";
import { recheckManifests } from "./manifest-fingerprint-recheck.js";
import { collectMedia } from "./media/gc.js";
import { mediaFitHandler, type PipelineDeps } from "./media/pipeline.js";
import { sweepScratch } from "./media/scratch.js";
import { mediaUploadedHandler } from "./media/uploaded.js";
import { notificationHandlers } from "./notifications.js";
import { createOutboxRelay, type IntervalLoop, type OutboxRelayOptions } from "./outbox-relay.js";
import { runPurgeJob } from "./purge.js";
import { revokeWorkspaceTokens } from "./purge-revoke.js";
import { expandRecurrences } from "./recurrence-expand.js";
import { JOB_QUEUES, PROVIDER_QUEUE_OPTIONS, parseJobPayload } from "./registry.js";
import { type RetentionDeps, runRetention } from "./retention.js";
import { fetchDueFeeds } from "./rss-fetch.js";
import { runOver } from "./run-over.js";
import { sessionsRevokeHandler } from "./sessions-revoke.js";
import { reverifyDomains } from "./sso-reverify.js";
import { sweepSsoSessions } from "./sso-sweep.js";
import { createTargetDelivery, type TargetDelivery } from "./target-delivery.js";
import { createWebhookDelivery, type WebhookDelivery } from "./webhook-delivery.js";
import { addWebhookFanout, webhookFanoutHandler } from "./webhook-fanout.js";
import { recomputeZones } from "./zone-recompute.js";

export interface WorkerOptions {
  readonly connectionString: string;
  readonly pool: AppPool;
  /** The auth role's pool: every worker that runs the outbox relay ends a removed member's sessions with it. */
  readonly authPool: AppPool;
  readonly logger: Logger;
  readonly role: "worker" | "all";
  /** Where the ledger of erasures and of acts to replay is kept: not the storage a media backup restores. */
  readonly ledger: StorageDriver;
  readonly media: Pick<PipelineDeps, "storage" | "scan" | "video" | "scratchDir"> & {
    // Set only for the filesystem driver: the nightly sweep of upload parts runs over it.
    readonly partsRoot?: string;
  };
  readonly mail: Pick<
    MailSenderOptions,
    "keys" | "pepper" | "smtpUrl" | "from" | "marketingFrom" | "publicOrigin"
  > & {
    /** Peppers this instance used before; what was made under one is still recognised. */
    readonly previousPeppers?: readonly MailSenderOptions["pepper"][];
  };
  /** Where the audit signing key is read from; absent, the daily close signs nothing. */
  readonly auditEnv?: NodeJS.ProcessEnv;
  readonly registry?: Registry;
  /** The egress client feeds are read with (a user URL under the operator policy); absent, no feed is read. */
  readonly feedFetch?: FeedFetch;
  /** The egress client and the workspace storage cap the links of a bulk import are fetched with; absent, a link is not fetched. */
  readonly importMedia?: { readonly getFile: ImportFetch; readonly cap: number | null } | undefined;
  // A provider with no adapter is admitted but never dispatched (its rows fail).
  readonly adapters?: AdapterMap;
  readonly fetchFor?: (manifest: Manifest, instanceHost: string | undefined) => typeof fetch;
  readonly resolveTxt?: AdapterContext["resolveTxt"];
  readonly heartbeatMs?: number;
  readonly relayIntervalMs?: number;
  readonly mailIntervalMs?: number;
  readonly ledgerIntervalMs?: number;
  /** The egress client of each kind of team chat; absent, no delivery is sent and the rows wait. */
  readonly targetFetch?: TargetFetchFor;
  readonly targetDeliveryIntervalMs?: number;
  /** The egress client webhooks are sent with; absent, no webhook is sent and the rows wait. */
  readonly webhookEgress?: WebhookEgress;
  /** What the company sign-in jobs reach the outside with; absent, they are not scheduled. */
  readonly sso?: {
    readonly resolveTxt: (name: string) => Promise<string[]>;
    /** The provider calls of the session sweep, redirects refused and answers bounded. */
    readonly fetch: typeof fetch;
    readonly operator?: OperatorPolicy;
  };
}
export interface StartedWorker {
  close(): Promise<void>;
}

const HEARTBEAT_MS = 30_000;
const RELAY_INTERVAL_MS = 1_000;
const POLL_SECONDS = 30;
// An upload can run for half an hour (a large video is copied twice at the storage's pace), so it has a relay of its
// own that takes one row at a time and beats its claim; the general relay never waits behind it. A smaller copy of a
// picture has another such lane: a post waits for it, so it never waits behind an upload.
const MEDIA_EVENTS = ["media.uploaded", "media.fit"];
const MEDIA_HANDLER_TIMEOUT_MS = 30 * 60_000;
const MEDIA_HEARTBEAT_MS = 60_000;
// The steps of a bulk import run as long as their work does: a fetch step moves up to 64 MiB for each of ten links, and a
// validate step waits for the media it fetched. The fetch lane takes one event at a time, like the media lane, and the claim
// gives one job at most two in flight; the other steps have a lane of their own so that a waiting step never holds back a fetch.
const IMPORT_FETCH_EVENTS = ["import.fetch"];
const IMPORT_STEP_EVENTS = ["import.validate", "import.commit"];
const IMPORT_FETCH_BATCH = 1;
const IMPORT_STEP_BATCH = 2;

function createRelays(
  options: Pick<OutboxRelayOptions, "pool" | "handlers" | "logger" | "intervalMs">,
): IntervalLoop {
  const general = createOutboxRelay({
    ...options,
    excludeTypes: [...MEDIA_EVENTS, ...IMPORT_FETCH_EVENTS, ...IMPORT_STEP_EVENTS],
  });
  const long = { handlerTimeoutMs: MEDIA_HANDLER_TIMEOUT_MS, heartbeatMs: MEDIA_HEARTBEAT_MS };
  const lanes = [
    ...MEDIA_EVENTS.map((type) => createOutboxRelay({ ...options, types: [type], batch: 1, ...long })),
    createOutboxRelay({ ...options, types: IMPORT_FETCH_EVENTS, batch: IMPORT_FETCH_BATCH, ...long }),
    createOutboxRelay({ ...options, types: IMPORT_STEP_EVENTS, batch: IMPORT_STEP_BATCH, ...long }),
  ];
  return {
    start() {
      general.start();
      for (const lane of lanes) lane.start();
    },
    async stop() {
      await Promise.all([general.stop(), ...lanes.map((lane) => lane.stop())]);
    },
  };
}
// A run refreshes at most this many channels; the sweep's order makes the next run start where this one stopped.
const REFRESH_BATCH = 100;

function logged(logger: Logger, queue: string, run: () => Promise<unknown>): Promise<void> {
  return run().then(
    () => undefined,
    (error: unknown) => {
      logger.error({ queue, err: error }, "job failed");
      throw error;
    },
  );
}

async function scheduleAuditClose(boss: PgBoss, deps: Omit<CloseDeps, "now">): Promise<void> {
  await boss.work("audit_head_close", { pollingIntervalSeconds: POLL_SECONDS }, (jobs) =>
    logged(deps.logger as Logger, "audit_head_close", async () => {
      for (const job of jobs) parseJobPayload("audit_head_close", job.data);
      await closeAuditHeads({ ...deps, now: new Date() });
    }),
  );
  await boss.schedule("audit_head_close", JOB_QUEUES.audit_head_close.cron, {}, { missed: "once" });
  await boss.work("audit_export_sweep", { pollingIntervalSeconds: POLL_SECONDS }, (jobs) =>
    logged(deps.logger as Logger, "audit_export_sweep", async () => {
      for (const job of jobs) parseJobPayload("audit_export_sweep", job.data);
      await sweepAuditExports({ pool: deps.pool, storage: deps.storage, now: new Date() });
    }),
  );
  await boss.schedule("audit_export_sweep", JOB_QUEUES.audit_export_sweep.cron, {}, { missed: "once" });
}

interface LifecycleDeps {
  readonly pool: AppPool;
  readonly media: WorkerOptions["media"];
  readonly ledger: StorageDriver;
  readonly logger: Logger;
  readonly credentials: CredentialService;
  readonly providers: Readonly<Record<string, ChannelProvider>>;
  readonly closing: AbortSignal;
}

// Erasures, purges and the sweep of expired exports: each queue is a wake-up, and the database rows are the truth.
async function scheduleLifecycle(boss: PgBoss, deps: LifecycleDeps): Promise<void> {
  const { pool, ledger, logger, credentials, providers, closing } = deps;
  const { storage } = deps.media;
  const revoke = (workspaceId: string) =>
    revokeWorkspaceTokens({ pool, credentials, providers, logger, closing }, workspaceId);
  const runs: [keyof typeof JOB_QUEUES, (signal: AbortSignal) => Promise<unknown>][] = [
    [
      "erasure_apply",
      async () => {
        try {
          await runErasures({ pool, storage, now: new Date(), logger });
        } finally {
          await sweepLedger({ pool, storage: ledger, now: new Date(), logger });
        }
      },
    ],
    [
      "purge",
      (signal) => {
        const over = runOver(Date.now, signal);
        return runPurgeJob({ pool, storage, now: new Date(), logger, revoke, closing, over });
      },
    ],
    ["export_sweep", () => runExportSweep({ pool, storage, ledger, now: new Date(), logger })],
  ];
  for (const [queue, run] of runs) {
    await boss.work(queue, { pollingIntervalSeconds: POLL_SECONDS }, (jobs) =>
      logged(logger, queue, async () => {
        for (const job of jobs) {
          parseJobPayload(queue, job.data);
          await run(job.signal);
        }
      }),
    );
    await boss.schedule(queue, JOB_QUEUES[queue].cron, {}, { missed: "once" });
  }
}

// Another driver removes a stale schedule: one left from a time the instance ran on the filesystem would never be
// worked and the queue lag would grow.
async function scheduleSweep(boss: PgBoss, logger: Logger, partsRoot: string | undefined): Promise<void> {
  if (partsRoot === undefined) return boss.unschedule("sweep_upload_parts");
  await boss.work("sweep_upload_parts", { pollingIntervalSeconds: POLL_SECONDS }, (jobs) =>
    logged(logger, "sweep_upload_parts", async () => {
      for (const job of jobs) parseJobPayload("sweep_upload_parts", job.data);
      await sweepUploadParts(partsRoot, logger);
    }),
  );
  await boss.schedule("sweep_upload_parts", JOB_QUEUES.sweep_upload_parts.cron, {}, { missed: "once" });
}

async function scheduleFeeds(
  boss: PgBoss,
  options: { pool: AppPool; logger: Logger; registry: Registry; getFeed: FeedFetch; closing: AbortSignal },
): Promise<void> {
  const { pool, logger, registry, getFeed, closing } = options;
  await boss.work("rss_fetch", { pollingIntervalSeconds: POLL_SECONDS }, (jobs) =>
    logged(logger, "rss_fetch", async () => {
      for (const job of jobs) parseJobPayload("rss_fetch", job.data);
      const now = new Date();
      const manifestDigests = Object.fromEntries(
        registry.manifests.map((manifest) => [manifest.id, snapshotOf(manifest, now).settingsDigest]),
      );
      const providers = Object.fromEntries(registry.manifests.map((manifest) => [manifest.id, { manifest }]));
      const clock = () => new Date();
      await fetchDueFeeds({ pool, logger, getFeed, now: clock, manifestDigests, providers, closing });
    }),
  );
  await boss.schedule("rss_fetch", JOB_QUEUES.rss_fetch.cron, {}, { missed: "once" });
}

async function scheduleManifestRecheck(
  boss: PgBoss,
  options: { pool: AppPool; logger: Logger; registry: Registry },
): Promise<void> {
  const { pool, logger, registry } = options;
  await boss.work("manifest_fingerprint_recheck", { pollingIntervalSeconds: POLL_SECONDS }, (jobs) =>
    logged(logger, "manifest_fingerprint_recheck", async () => {
      for (const job of jobs) parseJobPayload("manifest_fingerprint_recheck", job.data);
      const now = new Date();
      const digests = Object.fromEntries(
        registry.manifests.map((manifest) => [manifest.id, snapshotOf(manifest, now).settingsDigest]),
      );
      await recheckManifests({ pool, logger, digests });
    }),
  );
  await boss.schedule(
    "manifest_fingerprint_recheck",
    JOB_QUEUES.manifest_fingerprint_recheck.cron,
    {},
    { missed: "once" },
  );
}

async function scheduleSso(
  boss: PgBoss,
  options: {
    pool: AppPool;
    authPool: AppPool;
    logger: Logger;
    mail: Pick<WorkerOptions["mail"], "keys" | "pepper" | "previousPeppers">;
    sso: NonNullable<WorkerOptions["sso"]>;
    closing: AbortSignal;
  },
): Promise<void> {
  const { pool, authPool, logger, mail, sso, closing } = options;
  const { resolveTxt } = sso;
  await boss.work("sso_domain_reverify", { pollingIntervalSeconds: POLL_SECONDS }, (jobs) =>
    logged(logger, "sso_domain_reverify", async () => {
      for (const job of jobs) parseJobPayload("sso_domain_reverify", job.data);
      const { pepper, previousPeppers } = mail;
      await reverifyDomains({ pool, logger, pepper, previousPeppers, resolveTxt });
    }),
  );
  await boss.schedule("sso_domain_reverify", JOB_QUEUES.sso_domain_reverify.cron, {}, { missed: "once" });
  await boss.work("sso_session_sweep", { pollingIntervalSeconds: POLL_SECONDS }, (jobs) =>
    logged(logger, "sso_session_sweep", async () => {
      for (const job of jobs) parseJobPayload("sso_session_sweep", job.data);
      await sweepSsoSessions({
        pool,
        authPool,
        logger,
        keys: mail.keys,
        fetch: sso.fetch,
        now: Date.now,
        closing,
        ...(sso.operator === undefined ? {} : { operator: sso.operator }),
      });
    }),
  );
  await boss.schedule("sso_session_sweep", JOB_QUEUES.sso_session_sweep.cron, {}, { missed: "once" });
}

// The jobs that run only in a worker that was given what they call out with.
async function scheduleOptional(
  boss: PgBoss,
  options: Pick<WorkerOptions, "pool" | "authPool" | "logger" | "mail"> & {
    registry: Registry;
    feedFetch: WorkerOptions["feedFetch"] | undefined;
    sso: WorkerOptions["sso"] | undefined;
    closing: AbortSignal;
  },
): Promise<void> {
  const { pool, authPool, logger, registry, mail, feedFetch, sso, closing } = options;
  if (feedFetch) await scheduleFeeds(boss, { pool, logger, registry, getFeed: feedFetch, closing });
  if (sso) return scheduleSso(boss, { pool, authPool, logger, mail, sso, closing });
  await boss.unschedule("sso_domain_reverify");
  await boss.unschedule("sso_session_sweep");
}

async function scheduleRefresh(boss: PgBoss, closing: AbortSignal, options: LoopOptions): Promise<void> {
  const { pool, logger, credentials } = options;
  await boss.work("credential_refresh", { pollingIntervalSeconds: POLL_SECONDS }, (jobs) =>
    logged(logger, "credential_refresh", async () => {
      for (const job of jobs) parseJobPayload("credential_refresh", job.data);
      await sweepCredentials({ pool, credentials, logger, limit: REFRESH_BATCH, closing });
    }),
  );
  await boss.schedule("credential_refresh", JOB_QUEUES.credential_refresh.cron, {}, { missed: "once" });
}

const CHALLENGE_POLL_WINDOW_MS = 55_000;
const CHALLENGE_POLL_GAP_MS = 2_000;
// A run lasts 55 seconds and the next is queued each minute, so a worker that fetches only every 30 seconds
// would leave up to half a minute with no one reading the bot's updates.
const CHALLENGE_FETCH_SECONDS = 2;

const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

type LoopOptions = Pick<ChallengePollDeps, "pool" | "keys" | "fetchFor" | "resolveTxt" | "logger"> & {
  registry: Registry;
  adapters: AdapterMap;
  credentials: CredentialService;
};

// The most channels one run of the check takes; the rest wait for the next minute.
const CHECK_BATCH = 50;

async function scheduleChecks(boss: PgBoss, closing: AbortSignal, options: LoopOptions): Promise<void> {
  const { pool, logger, credentials, registry, adapters } = options;
  const checker = createHealthChecker({ credentials, now: () => new Date() });
  const providers = channelProvidersOf(registry, adapters);
  await boss.work("channel_check", { pollingIntervalSeconds: POLL_SECONDS }, (jobs) =>
    logged(logger, "channel_check", async () => {
      for (const job of jobs) parseJobPayload("channel_check", job.data);
      await checkDueChannels({ pool, logger, checker, providers, limit: CHECK_BATCH, closing });
    }),
  );
  await boss.schedule("channel_check", JOB_QUEUES.channel_check.cron, {}, { missed: "once" });
}

// The jobs that run on a cron and loop inside their run.
async function scheduleLoops(boss: PgBoss, closing: AbortSignal, options: LoopOptions): Promise<void> {
  await scheduleRefresh(boss, closing, options);
  await scheduleChecks(boss, closing, options);
  await scheduleChallengePoll(boss, closing, options);
}

async function scheduleChallengePoll(
  boss: PgBoss,
  closing: AbortSignal,
  options: LoopOptions,
): Promise<void> {
  const { registry, adapters, credentials: _credentials, ...rest } = options;
  const providers = channelProvidersOf(registry, adapters);
  const deps = { ...rest, providers, now: () => new Date(), closing };
  await boss.work("connect_challenge_poll", { pollingIntervalSeconds: CHALLENGE_FETCH_SECONDS }, (jobs) =>
    logged(deps.logger, "connect_challenge_poll", async () => {
      for (const job of jobs) parseJobPayload("connect_challenge_poll", job.data);
      const end = Date.now() + CHALLENGE_POLL_WINDOW_MS;
      while (!closing.aborted && Date.now() < end) {
        await runChallengePoll(deps);
        await pause(CHALLENGE_POLL_GAP_MS, closing);
      }
    }),
  );
  await boss.schedule(
    "connect_challenge_poll",
    JOB_QUEUES.connect_challenge_poll.cron,
    {},
    { missed: "once" },
  );
}

async function registerImportSweep(boss: PgBoss, pool: AppPool, logger: Logger): Promise<void> {
  await boss.work("import_sweep", { pollingIntervalSeconds: POLL_SECONDS }, (jobs) =>
    logged(logger, "import_sweep", async () => {
      for (const job of jobs) parseJobPayload("import_sweep", job.data);
      await sweepImports(pool);
    }),
  );
  await boss.schedule("import_sweep", JOB_QUEUES.import_sweep.cron, {}, { missed: "once" });
}

async function register(
  boss: PgBoss,
  pool: AppPool,
  logger: Logger,
  media: WorkerOptions["media"],
  limits: ProviderLimits,
  closing: AbortSignal,
): Promise<void> {
  const options = { pollingIntervalSeconds: POLL_SECONDS };
  await boss.work("media_gc", options, (jobs) =>
    logged(logger, "media_gc", async () => {
      for (const job of jobs) parseJobPayload("media_gc", job.data);
      await collectMedia({ pool, storage: media.storage, logger });
    }),
  );
  await boss.work("zone_recompute", options, (jobs) =>
    logged(logger, "zone_recompute", async () => {
      for (const job of jobs) parseJobPayload("zone_recompute", job.data);
      await recomputeZones({ pool, logger });
    }),
  );
  await boss.work("digest", options, (jobs) =>
    logged(logger, "digest", async () => {
      for (const job of jobs) parseJobPayload("digest", job.data);
      await runDigests({ pool, logger, closing });
    }),
  );
  await boss.work("recurrence_expand", options, (jobs) =>
    logged(logger, "recurrence_expand", async () => {
      for (const job of jobs) parseJobPayload("recurrence_expand", job.data);
      await expandRecurrences({ pool, logger, margins: limits.margins, now: () => new Date() });
    }),
  );
  await boss.work("evergreen_fill", options, (jobs) =>
    logged(logger, "evergreen_fill", async () => {
      for (const job of jobs) parseJobPayload("evergreen_fill", job.data);
      await fillPools({ pool, logger, limits, now: () => new Date() });
    }),
  );
  await boss.work("ensure_partitions", options, (jobs) =>
    logged(logger, "ensure_partitions", async () => {
      for (const job of jobs) parseJobPayload("ensure_partitions", job.data);
      await ensurePartitions(pool);
    }),
  );
  await registerRetention(boss, { pool, logger, storage: media.storage }, closing);
  const missed = { missed: "once" } as const;
  await boss.schedule("ensure_partitions", JOB_QUEUES.ensure_partitions.cron, {}, missed);
  await boss.schedule("media_gc", JOB_QUEUES.media_gc.cron, {}, missed);
  await boss.schedule("zone_recompute", JOB_QUEUES.zone_recompute.cron, {}, missed);
  await boss.schedule("digest", JOB_QUEUES.digest.cron, {}, missed);
  await boss.schedule("recurrence_expand", JOB_QUEUES.recurrence_expand.cron, {}, missed);
  await boss.schedule("evergreen_fill", JOB_QUEUES.evergreen_fill.cron, {}, missed);
  await scheduleSweep(boss, logger, media.partsRoot);
}

// One run goes over every retention class; a stopping process or an expired job starts no further one.
async function registerRetention(
  boss: PgBoss,
  deps: Omit<RetentionDeps, "now" | "signal">,
  closing: AbortSignal,
): Promise<void> {
  await boss.work("purge_expired", { pollingIntervalSeconds: POLL_SECONDS }, (jobs) =>
    logged(deps.logger, "purge_expired", async () => {
      for (const job of jobs) {
        parseJobPayload("purge_expired", job.data);
        const signal = AbortSignal.any([job.signal, closing]);
        await runRetention({ ...deps, now: Date.now, signal });
      }
    }),
  );
  // An earlier version kept one schedule for each retention class.
  for (const { key } of await boss.getSchedules("purge_expired")) {
    if (key) await boss.unschedule("purge_expired", key);
  }
  await boss.schedule("purge_expired", JOB_QUEUES.purge_expired.cron, {}, { missed: "once" });
}

// The mail sender's key ring is the instance's, and it also opens the credentials of the channels a send is for; no
// worker call reaches the network except through an adapter's own egress.
const mailSecrets = (mail: WorkerOptions["mail"]) => ({
  keys: mail.keys,
  pepper: mail.pepper,
  fetch: refuseEgress(),
  now: () => new Date(),
});

// The team-chat delivery runs only in a worker that was given the egress clients to send with.
function deliveryOf(
  options: Pick<WorkerOptions, "pool" | "logger" | "mail" | "targetFetch" | "targetDeliveryIntervalMs">,
): TargetDelivery | undefined {
  const { pool, logger, mail, targetFetch, targetDeliveryIntervalMs } = options;
  if (targetFetch === undefined) return undefined;
  return createTargetDelivery({
    pool,
    logger,
    keys: mail.keys,
    fetchFor: targetFetch,
    publicOrigin: mail.publicOrigin,
    ...(targetDeliveryIntervalMs === undefined ? {} : { intervalMs: targetDeliveryIntervalMs }),
  });
}

// Webhooks are delivered only by a worker that was given the egress client to send with.
function webhookDeliveryOf(
  options: Pick<WorkerOptions, "pool" | "logger" | "mail" | "webhookEgress">,
): WebhookDelivery | undefined {
  const { pool, logger, mail, webhookEgress } = options;
  if (webhookEgress === undefined) return undefined;
  return createWebhookDelivery({ pool, logger, keys: mail.keys, egress: webhookEgress });
}

const deliveriesOf = (
  options: Parameters<typeof deliveryOf>[0] & Parameters<typeof webhookDeliveryOf>[0],
) => [deliveryOf(options), webhookDeliveryOf(options)];

type RelayHandlerDeps = Pick<
  WorkerOptions,
  "pool" | "logger" | "ledger" | "media" | "adapters" | "resolveTxt" | "importMedia"
> & {
  readonly authPool: AppPool;
  readonly registry: Registry;
  readonly credentials: ReturnType<typeof createCredentialService>;
  readonly fetchFor: NonNullable<WorkerOptions["fetchFor"]>;
  readonly providers: Readonly<Record<string, ChannelProvider>>;
  readonly pepper: WorkerOptions["mail"]["pepper"];
};

// A worker with no egress client for imports ends each row that has links with a fixed reason instead of fetching.
const NO_IMPORT_FETCH = { getFile: null, cap: null };

function importHandlers(
  { pool, logger, media }: Pick<RelayHandlerDeps, "pool" | "logger" | "media">,
  providers: RelayHandlerDeps["providers"],
  importMedia: WorkerOptions["importMedia"],
) {
  const now = () => new Date();
  return {
    "import.fetch": importFetchHandler({
      pool,
      logger,
      storage: media.storage,
      ...(importMedia ?? NO_IMPORT_FETCH),
    }),
    "import.validate": importValidateHandler({ pool, logger, providers, now }),
    "import.commit": importCommitHandler({ pool, logger, providers, now }),
  };
}

// One handler for each outbox type a worker acts on.
function relayHandlers({ providers, importMedia, pepper, ...base }: RelayHandlerDeps) {
  const { pool, logger, ledger, media, adapters = {}, credentials, registry, authPool, ...egress } = base;
  const handlers = {
    ...importHandlers(base, providers, importMedia),
    ...notificationHandlers({ pool }),
    ...sessionsRevokeHandler(authPool),
    "media.uploaded": mediaUploadedHandler({ pool, logger, ...media }),
    "media.fit": mediaFitHandler({ pool, logger, ...media }),
    "audit.export_requested": auditExportHandler({ pool, storage: media.storage, logger }),
    "export.requested": exportHandler({ pool, storage: media.storage, logger }),
    "erasure.ledger_written": ledgerHandler({ pool, storage: ledger, logger }),
    "access.recorded": accessLedgerHandler({ pool, storage: ledger, pepper }),
    "operation.published": confirmationHandler({ pool, logger, registry, adapters, credentials, ...egress }),
  };
  return addWebhookFanout(handlers, webhookFanoutHandler({ pool, now: Date.now }));
}

// The first beat is made before this returns, so a worker that cannot reach the database fails its start instead of
// looking alive.
export async function startWorker({
  connectionString,
  pool,
  authPool,
  logger,
  role,
  ledger,
  media,
  mail,
  auditEnv = {},
  registry = createRegistry(builtInManifests),
  feedFetch,
  importMedia,
  adapters = {},
  fetchFor = refuseEgress,
  resolveTxt,
  heartbeatMs = HEARTBEAT_MS,
  relayIntervalMs = RELAY_INTERVAL_MS,
  mailIntervalMs = RELAY_INTERVAL_MS,
  ledgerIntervalMs,
  sso,
  ...chat
}: WorkerOptions): Promise<StartedWorker> {
  const boss = createBoss(connectionString, (error) => logger.error({ err: error }, "job queue error"));
  const workerId = randomUUID();
  const closing = new AbortController();
  const beat = () =>
    withSystem(pool, "heartbeat", (tx) => tx.query("SELECT app.worker_heartbeat($1, $2)", [workerId, role]));
  const mailOptions = { ...mail, storage: media.storage, pool, logger, intervalMs: mailIntervalMs };
  const sender = createMailSender(mailOptions);
  const deliveries = deliveriesOf({ pool, logger, mail, ...chat });
  const egress = { fetchFor, resolveTxt };
  const providers = channelProvidersOf(registry, adapters);
  const limits = providerLimits(registry.manifests);
  const credentials = createCredentialService({ ...egress, ...mailSecrets(mail), pool, logger, providers });
  const relayDeps = { pool, authPool, logger, ledger, media, registry, adapters, credentials, providers };
  const { pepper } = mail;
  const handlers = relayHandlers({ ...relayDeps, ...egress, importMedia, pepper });
  const relays = createRelays({ pool, handlers, logger, intervalMs: relayIntervalMs });
  const sends = { pool, boss, registry, logger, adapters, ...egress, credentials, storage: media.storage };
  const tick = createLedgerTick({
    ...sends,
    ...(ledgerIntervalMs === undefined ? {} : { intervalMs: ledgerIntervalMs }),
  });
  // A failed start stops the client, so its pool never stays open: `start` opens the pool before it checks the schema.
  try {
    await sweepScratch(media.scratchDir);
    await boss.start();
    // Idempotent: a provider added without `shoutory migrate` must not stall admission on a queue that is missing.
    for (const name of registry.allQueueNames()) await boss.createQueue(name, PROVIDER_QUEUE_OPTIONS);
    await register(boss, pool, logger, media, limits, closing.signal);
    await registerImportSweep(boss, pool, logger);
    await scheduleAuditClose(boss, { pool, logger, storage: media.storage, env: auditEnv });
    await scheduleManifestRecheck(boss, { pool, logger, registry });
    const stops = { closing: closing.signal };
    await scheduleLifecycle(boss, { pool, logger, ledger, media, credentials, providers, ...stops });
    await scheduleOptional(boss, { pool, authPool, logger, registry, mail, feedFetch, sso, ...stops });
    await scheduleLoops(boss, closing.signal, { ...sends, keys: mail.keys });
    await subscribePublish({ ...sends, owner: `worker-${workerId}`, closing: closing.signal });
    await beat();
  } catch (error) {
    await boss
      .stop({ graceful: false })
      .catch((stopError: unknown) => logger.error({ err: stopError }, "job queue did not stop"));
    throw error;
  }
  for (const loop of [relays, sender, ...deliveries, tick]) loop?.start();
  const timer = setInterval(() => {
    beat().catch((error: unknown) => logger.error({ err: error }, "worker heartbeat failed"));
  }, heartbeatMs);
  return {
    async close() {
      clearInterval(timer);
      // A turn in flight hands its row back and no new one starts; the queue client waits for the turns when it stops.
      closing.abort();
      const queues = [...Object.keys(JOB_QUEUES), ...registry.allQueueNames()];
      await finishWork(boss, queues, [tick, relays, sender, ...deliveries]);
    },
  };
}

// No job is fetched once this begins, and every wait shares one limit. The queue client stops last: the tick sends
// its wake-ups through it.
async function finishWork(
  boss: PgBoss,
  queues: readonly string[],
  loops: readonly (Pick<IntervalLoop, "stop"> | undefined)[],
): Promise<void> {
  const until = Date.now() + STOP_WAIT_MS;
  await Promise.all(queues.map((queue) => boss.offWork(queue, { wait: false })));
  await Promise.all(loops.map((loop) => loop?.stop()));
  await boss.stop({ graceful: true, timeout: until - Date.now() });
}
