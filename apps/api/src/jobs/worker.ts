import { randomUUID } from "node:crypto";
import type { ProviderLimits } from "@shoutory/core/evergreen/pick";
import type { StorageDriver } from "@shoutory/core/storage";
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
import type { ImportFetch } from "../media/fetch.js";
import type { TargetFetchFor } from "../notify/targets/send.js";
import { STOP_WAIT_MS } from "../shutdown.js";
import type { S3Multipart } from "../storage/s3-driver.js";
import type { WebhookEgress } from "../webhooks/address.js";
import { accessLedgerHandler } from "./access-ledger.js";
import { sweepAiCalls } from "./ai-call-sweep.js";
import { auditExportHandler, sweepAuditExports } from "./audit-export.js";
import { closeAuditHeads } from "./audit-head-close.js";
import { createBoss } from "./boss.js";
import { checkDueChannels } from "./channel-checks.js";
import { confirmationHandler } from "./confirmation-read-back.js";
import { runChallengePoll } from "./connect-challenge.js";
import { runDigests } from "./digest.js";
import { ledgerHandler, runErasures, sweepLedger } from "./erasure.js";
import { fillPools } from "./evergreen-fill.js";
import { exportHandler, runExportSweep } from "./export.js";
import { importCommitHandler } from "./import/commit.js";
import { importFetchHandler } from "./import/fetch.js";
import { importValidateHandler } from "./import/validate.js";
import { refuseEgress } from "./ledger/held.js";
import { sendWaitingHandler } from "./ledger/send-wake.js";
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
import { ADMIT_QUEUE, JOB_QUEUES, PROVIDER_QUEUE_OPTIONS, parseJobPayload } from "./registry.js";
import { runRetention } from "./retention.js";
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
  readonly logger: Logger;
  /** Names this process as the owner of the leases it takes. */
  readonly workerId?: string;
  /** Where the ledger of erasures and of acts to replay is kept: not the storage a media backup restores. */
  readonly ledger: StorageDriver;
  readonly media: Pick<PipelineDeps, "storage" | "scan" | "video" | "scratchDir"> & {
    // Set only for the filesystem driver: the nightly sweep of upload parts runs over it.
    readonly partsRoot?: string;
    // Set only for the S3 driver.
    readonly multipart?: S3Multipart;
  };
  readonly mail: Pick<
    MailSenderOptions,
    "keys" | "pepper" | "smtpUrl" | "from" | "marketingFrom" | "publicOrigin" | "originPolicy"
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

/** One queue the worker serves; with no `run`, its schedule is removed. */
interface Upkeep {
  readonly queue: keyof typeof JOB_QUEUES;
  readonly run: ((signal: AbortSignal) => Promise<unknown>) | null;
  readonly pollingIntervalSeconds?: number;
  /** A person waits for this one: a run is queued as the worker starts, for the cron can be 90 seconds away. */
  readonly atStart?: true;
}

type UpkeepDeps = Pick<WorkerOptions, "pool" | "logger" | "ledger" | "media" | "mail"> & {
  readonly feedFetch: WorkerOptions["feedFetch"] | undefined;
  readonly sso: WorkerOptions["sso"] | undefined;
  readonly resolveTxt: WorkerOptions["resolveTxt"] | undefined;
  readonly auditEnv: NodeJS.ProcessEnv;
  readonly registry: Registry;
  readonly adapters: AdapterMap;
  readonly credentials: CredentialService;
  readonly providers: Readonly<Record<string, ChannelProvider>>;
  readonly limits: ProviderLimits;
  readonly fetchFor: NonNullable<WorkerOptions["fetchFor"]>;
  /** The egress of an address a member names, which a channel's picture is fetched with; absent, none is. */
  readonly pictureFetch: ImportFetch | undefined;
  readonly closing: AbortSignal;
};

const digestsOf = (registry: Registry, now: Date) =>
  Object.fromEntries(
    registry.manifests.map((manifest) => [manifest.id, snapshotOf(manifest, now).settingsDigest]),
  );

function contentUpkeep({ pool, logger, media, limits, closing }: UpkeepDeps): Upkeep[] {
  const { storage, multipart, partsRoot } = media;
  const now = () => new Date();
  const retention = (signal: AbortSignal) =>
    runRetention({ pool, logger, storage, now: Date.now, signal: AbortSignal.any([signal, closing]) });
  return [
    { queue: "media_gc", run: () => collectMedia({ pool, storage, multipart, logger }) },
    { queue: "zone_recompute", run: () => recomputeZones({ pool, logger }) },
    { queue: "digest", run: () => runDigests({ pool, logger, closing }) },
    {
      queue: "recurrence_expand",
      run: () => expandRecurrences({ pool, logger, margins: limits.margins, now }),
    },
    { queue: "evergreen_fill", run: () => fillPools({ pool, logger, limits, now }) },
    { queue: "ensure_partitions", run: () => ensurePartitions(pool) },
    // One run goes over every retention class; a stopping process or an expired job starts no further one.
    { queue: "purge_expired", run: retention },
    // Another driver removes a stale schedule: one left from a time the instance ran on the filesystem would never be
    // worked and the queue lag would grow.
    {
      queue: "sweep_upload_parts",
      run: partsRoot === undefined ? null : () => sweepUploadParts(partsRoot, logger),
    },
    { queue: "import_sweep", run: () => sweepImports(pool) },
    { queue: "ai_call_sweep", run: () => sweepAiCalls({ pool, logger, now: Date.now, closing }) },
  ];
}

function recordUpkeep({ pool, logger, media, registry, auditEnv }: UpkeepDeps): Upkeep[] {
  const { storage } = media;
  return [
    {
      queue: "audit_head_close",
      run: () => closeAuditHeads({ pool, logger, storage, env: auditEnv, now: new Date() }),
    },
    { queue: "audit_export_sweep", run: () => sweepAuditExports({ pool, storage, now: new Date() }) },
    {
      queue: "manifest_fingerprint_recheck",
      run: () => recheckManifests({ pool, logger, digests: digestsOf(registry, new Date()) }),
    },
  ];
}

// Erasures, purges and the sweep of expired exports: each queue is a wake-up, and the database rows are the truth.
function lifecycleUpkeep(deps: UpkeepDeps): Upkeep[] {
  const { pool, ledger, logger, media, credentials, providers, closing } = deps;
  const { storage } = media;
  const revoke = (workspaceId: string) =>
    revokeWorkspaceTokens({ pool, credentials, providers, logger, closing }, workspaceId);
  const erase = async (signal: AbortSignal) => {
    const over = runOver(Date.now, signal);
    try {
      await runErasures({ pool, storage, ledger, now: new Date(), logger, revoke, closing, over });
    } finally {
      await sweepLedger({ pool, storage: ledger, now: new Date(), logger });
    }
  };
  const purge = (signal: AbortSignal) => {
    const over = runOver(Date.now, signal);
    return runPurgeJob({ pool, storage, ledger, now: new Date(), logger, revoke, closing, over });
  };
  return [
    { queue: "erasure_apply", run: erase },
    { queue: "purge", run: purge },
    { queue: "export_sweep", run: () => runExportSweep({ pool, storage, ledger, now: new Date(), logger }) },
  ];
}

function feedUpkeep({ pool, logger, registry, feedFetch: getFeed, closing }: UpkeepDeps): Upkeep[] {
  if (getFeed === undefined) return [];
  const run = () => {
    const manifestDigests = digestsOf(registry, new Date());
    const providers = Object.fromEntries(registry.manifests.map((manifest) => [manifest.id, { manifest }]));
    const now = () => new Date();
    return fetchDueFeeds({ pool, logger, getFeed, now, manifestDigests, providers, closing });
  };
  return [{ queue: "rss_fetch", run }];
}

function ssoUpkeep({ pool, logger, mail, sso, closing }: UpkeepDeps): Upkeep[] {
  if (sso === undefined) {
    return [
      { queue: "sso_domain_reverify", run: null },
      { queue: "sso_session_sweep", run: null },
    ];
  }
  const { pepper, previousPeppers, keys } = mail;
  const { resolveTxt, operator } = sso;
  const sweep = () =>
    sweepSsoSessions({
      pool,
      logger,
      keys,
      fetch: sso.fetch,
      now: Date.now,
      closing,
      ...(operator === undefined ? {} : { operator }),
    });
  return [
    {
      queue: "sso_domain_reverify",
      run: () => reverifyDomains({ pool, logger, pepper, previousPeppers, resolveTxt }),
    },
    { queue: "sso_session_sweep", run: sweep },
  ];
}

const CHALLENGE_POLL_WINDOW_MS = 55_000;
const CHALLENGE_POLL_GAP_MS = 2_000;
// A run lasts 55 seconds and the next is queued each minute, so a worker that fetches only every 30 seconds
// would leave up to half a minute with no one reading the bot's updates.
const CHALLENGE_FETCH_SECONDS = 2;

const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    // A signal that has already fired calls no listener.
    if (signal.aborted) return resolve();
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

// The most channels one run of the check takes; the rest wait for the next minute.
const CHECK_BATCH = 50;

// The jobs that run on a cron and loop inside their run.
function channelUpkeep(deps: UpkeepDeps): Upkeep[] {
  const { pool, logger, credentials, providers, closing, mail, fetchFor, resolveTxt } = deps;
  const now = () => new Date();
  const checker = createHealthChecker({ credentials, now });
  const limit = CHECK_BATCH;
  const { storage, scratchDir } = deps.media;
  const pictures = { storage, scratchDir, mediaImportFetch: deps.pictureFetch, credentials };
  const poll = { pool, logger, providers, keys: mail.keys, fetchFor, resolveTxt, now, closing };
  const pollForARun = async () => {
    const end = Date.now() + CHALLENGE_POLL_WINDOW_MS;
    while (!closing.aborted && Date.now() < end) {
      await runChallengePoll(poll);
      await pause(CHALLENGE_POLL_GAP_MS, closing);
    }
  };
  return [
    {
      queue: "credential_refresh",
      run: () => sweepCredentials({ pool, credentials, logger, limit: REFRESH_BATCH, closing }),
    },
    {
      queue: "channel_check",
      run: () => checkDueChannels({ pool, logger, checker, providers, limit, closing, ...pictures }),
    },
    {
      queue: "connect_challenge_poll",
      run: pollForARun,
      pollingIntervalSeconds: CHALLENGE_FETCH_SECONDS,
      atStart: true,
    },
  ];
}

// Every queue of the worker, in the order they start.
const upkeepOf = (deps: UpkeepDeps): Upkeep[] =>
  [contentUpkeep, recordUpkeep, lifecycleUpkeep, feedUpkeep, ssoUpkeep, channelUpkeep].flatMap((part) =>
    part(deps),
  );

async function scheduleUpkeep(boss: PgBoss, logger: Logger, table: readonly Upkeep[]): Promise<void> {
  // An earlier version kept one schedule for each retention class.
  for (const { key } of await boss.getSchedules("purge_expired")) {
    if (key) await boss.unschedule("purge_expired", key);
  }
  for (const { queue, run, pollingIntervalSeconds = POLL_SECONDS, atStart } of table) {
    if (run === null) {
      await boss.unschedule(queue);
      continue;
    }
    if (atStart) await boss.send(queue, {});
    // No queue asks for a batch, so one delivery holds one job.
    await boss.work(queue, { pollingIntervalSeconds }, (jobs) =>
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
  readonly registry: Registry;
  readonly credentials: ReturnType<typeof createCredentialService>;
  readonly fetchFor: NonNullable<WorkerOptions["fetchFor"]>;
  readonly providers: Readonly<Record<string, ChannelProvider>>;
  readonly pepper: WorkerOptions["mail"]["pepper"];
  readonly boss: PgBoss;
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
  const { pool, logger, ledger, media, adapters = {}, credentials, registry, boss, ...egress } = base;
  const handlers = {
    ...importHandlers(base, providers, importMedia),
    ...notificationHandlers({ pool }),
    // Replaces the type's "nothing to do" of the notices: it tells nobody, and it has a wake-up to defer.
    "post.send_waiting": sendWaitingHandler({ pool, boss }),
    ...sessionsRevokeHandler(pool),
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

export async function startWorker({
  connectionString,
  pool,
  logger,
  workerId = randomUUID(),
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
  relayIntervalMs = RELAY_INTERVAL_MS,
  mailIntervalMs = RELAY_INTERVAL_MS,
  ledgerIntervalMs,
  sso,
  ...chat
}: WorkerOptions): Promise<StartedWorker> {
  const boss = createBoss(connectionString, (error) => logger.error({ err: error }, "job queue error"));
  const closing = new AbortController();
  const mailOptions = { ...mail, storage: media.storage, pool, logger, intervalMs: mailIntervalMs };
  const sender = createMailSender(mailOptions);
  const deliveries = deliveriesOf({ pool, logger, mail, ...chat });
  const egress = { fetchFor, resolveTxt };
  const providers = channelProvidersOf(registry, adapters);
  const limits = providerLimits(registry.manifests);
  const credentials = createCredentialService({ ...egress, ...mailSecrets(mail), pool, logger, providers });
  const relayDeps = { pool, logger, ledger, media, registry, adapters, credentials, providers, boss };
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
    for (const name of [ADMIT_QUEUE, ...registry.allQueueNames()])
      await boss.createQueue(name, PROVIDER_QUEUE_OPTIONS);
    const pictureFetch = importMedia?.getFile;
    const given = { ...relayDeps, ...egress, mail, feedFetch, sso, auditEnv, limits, pictureFetch };
    await scheduleUpkeep(boss, logger, upkeepOf({ ...given, closing: closing.signal }));
    await subscribePublish({ ...sends, owner: `worker-${workerId}`, closing: closing.signal });
    // Fetched each second, so a wake-up deferred to a moment is not held back for the queue's default poll.
    await boss.work(ADMIT_QUEUE, { pollingIntervalSeconds: 1 }, () => tick.admit());
  } catch (error) {
    await boss
      .stop({ graceful: false })
      .catch((stopError: unknown) => logger.error({ err: stopError }, "job queue did not stop"));
    throw error;
  }
  for (const loop of [relays, sender, ...deliveries, tick]) loop?.start();
  return {
    async close() {
      // A turn in flight hands its row back and no new one starts; the queue client waits for the turns when it stops.
      closing.abort();
      const queues = [...Object.keys(JOB_QUEUES), ADMIT_QUEUE, ...registry.allQueueNames()];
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
