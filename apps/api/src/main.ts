import { realpathSync } from "node:fs";
import type { Server } from "node:http";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { assertUtc, type Config, databaseUrlOf, parseEnv, parseEnvWithoutKeys } from "@shoutory/core/config";
import type { OriginPolicy } from "@shoutory/core/http/origin-policy";
import { assertKeyIdsLoaded } from "@shoutory/core/keys";
import type { StorageDriver } from "@shoutory/core/storage";
import { labelPepper } from "@shoutory/db/context/pepper";
import {
  type AppConnection,
  type AppPool,
  createAppPool,
  createAuthDb,
  WORKER_POOL_MAX,
} from "@shoutory/db/pool";
import { assertMigrationsApplied, sealedKeyIds } from "@shoutory/db/startup";
import { builtInManifests, createBuiltInAdapters } from "@shoutory/provider-registry";
import { closeEgress, type EgressRequest, egressFetch } from "@shoutory/provider-sdk/egress";
import { fetchOf } from "@shoutory/provider-sdk/egress/fetch-adapter";
import { createOperatorPolicy, type OperatorPolicy } from "@shoutory/provider-sdk/egress/policy";
import { egressResolveTxt } from "@shoutory/provider-sdk/egress/txt";
import { createRegistry } from "@shoutory/provider-sdk/registry";
import { type AppOptions, createApp } from "./app.js";
import { createAuth } from "./auth/auth.js";
import { RANGE_HOST } from "./auth/hibp.js";
import { upsertCliClient } from "./auth/oauth-provider/cli-client.js";
import { GITHUB_API_HOST } from "./auth/social-credentials.js";
import type { HealthProvider } from "./channels/health.js";
import { providerEgress } from "./channels/provider-egress.js";
import { type CliIo, run } from "./cli/main.js";
import { openWorkerPort, type WorkerPort } from "./health/worker-port.js";
import { requestLogSettled } from "./http/define-route.js";
import { refuseEgress } from "./jobs/ledger/held.js";
import { checkFfmpegPath, checkFfprobePath } from "./jobs/media/probe-run.js";
import { createClamdScan } from "./jobs/media/scan.js";
import { sweepScratch } from "./jobs/media/scratch.js";
import { startWorker } from "./jobs/worker.js";
import { type KeyLoader, type LoadedRing, loadKeyRing } from "./keys/loader.js";
import { createLogger, type Logger } from "./logging/logger.js";
import { collectSecrets, createScrubber } from "./logging/scrub.js";
import { TARGET_HOSTS } from "./notify/targets/kinds.js";
import type { TargetFetchFor } from "./notify/targets/send.js";
import { createEventHub, type EventHub } from "./realtime/hub.js";
import { createRestoreGate, type Gated } from "./restore/gate.js";
import {
  closeServer,
  closeTogether,
  drain,
  firstOnly,
  type Stoppable,
  settleThenEnd,
  stopInOrder,
} from "./shutdown.js";
import { createLedgerDriver, createStorageDriver } from "./storage/driver.js";
import {
  createS3Multipart,
  createS3Presigner,
  type S3Multipart,
  type S3Presigner,
} from "./storage/s3-driver.js";
import { type CopyIdentity, type CopyReporter, copyIdentity, createCopyReporter } from "./telemetry/copy.js";
import { telemetry, telemetryFailure } from "./telemetry/preload.js";
import { createRequestMinutes } from "./telemetry/requests.js";
import type { WebhookEgress } from "./webhooks/address.js";

/** @public */
export type { KeyLoader, KeyLoaderContext } from "./keys/loader.js";

/** @public */
export interface RunningWorker {
  close(): Promise<void>;
  /** Settles after the worker stopped itself on a restored database; the process then ends with a failure. */
  readonly lost?: Promise<void>;
}
/** @public */
export interface RunningServer extends RunningWorker {
  readonly port: number;
}
export type Started =
  { readonly exitCode: number } | { readonly server: RunningServer } | { readonly worker: RunningWorker };

/**
 * What a plug-in build adds to the server; the self-host start has none.
 * @public
 */
export interface Composition {
  readonly routes: NonNullable<AppOptions["routes"]>;
  /** Supplies the key ring once at start; when set, no SHOUTORY_KEK_ variable is accepted. */
  readonly keys?: KeyLoader;
  /** Judges request origins and builds link bases; without it only the public origin is allowed. */
  readonly originPolicy?: OriginPolicy;
}

const EXIT_FAILED = 1;

function listen(
  handler: (request: Request, env: unknown) => Response | Promise<Response>,
  port: number,
  host: string | undefined,
) {
  return new Promise<RunningServer>((done, fail) => {
    const server = serve({ fetch: handler, port, ...(host ? { hostname: host } : {}) }, (info) => {
      server.off("error", fail);
      done({
        port: info.port,
        close: () => closeServer(server as Server),
      });
    });
    server.once("error", fail);
  });
}

// One policy per process, so every caller shares the same connection pools and one call closes them.
const operators = new WeakMap<Config, OperatorPolicy>();

function operatorOf(config: Config): OperatorPolicy {
  let operator = operators.get(config);
  if (operator === undefined) {
    operator = createOperatorPolicy({ allowCidrs: config.egressAllowCidrs });
    operators.set(config, operator);
  }
  return operator;
}

function boundEgress(config: Config) {
  const operator = operatorOf(config);
  const request = { kind: "provider", egressHosts: [RANGE_HOST] } as const;
  return (req: EgressRequest) => egressFetch(req, { request, operator });
}

function githubEgress(config: Config) {
  const operator = operatorOf(config);
  const request = { kind: "provider", egressHosts: [GITHUB_API_HOST] } as const;
  return (req: EgressRequest) => egressFetch(req, { request, operator });
}

// One client for each kind of team chat, held to that kind's own host.
function targetEgress(config: Config): TargetFetchFor {
  const operator = operatorOf(config);
  return (kind) => {
    const request = { kind: "provider", egressHosts: [TARGET_HOSTS[kind]] } as const;
    return (req: EgressRequest) => egressFetch(req, { request, operator });
  };
}

// A webhook address is named by a member: one client under the operator policy, and the save-time lookup with it.
function webhookEgress(config: Config): WebhookEgress {
  const operator = operatorOf(config);
  return { fetch: importFetch(config), lookup: operator.lookup, allows: operator.allows };
}

// The egress clients of the API process: the four that take an address a member names, and the team chats' own.
function apiEgress(config: Config) {
  return {
    webhooks: webhookEgress(config),
    mediaImportFetch: importFetch(config),
    feedFetch: importFetch(config),
    shortenerFetch: importFetch(config),
    targetFetch: targetEgress(config),
    ai: {
      egress: egressFetch,
      operator: operatorOf(config),
      localServers: config.aiLocalServers,
    },
  };
}

function importFetch(config: Config) {
  const operator = operatorOf(config);
  const request = { kind: "user_url" } as const;
  return (req: EgressRequest) => egressFetch(req, { request, operator });
}

const providerFetch = (config: Config) => providerEgress(operatorOf(config));

// A company sign-in reaches its provider only through the operator's policy: a redirect is refused, and a document,
// a key set or a token answer larger than this is too large to be one.
const SSO_ANSWER_BYTES = 262_144;
const SSO_TIMEOUT_MS = 10_000;

function ssoEgress(config: Config): typeof fetch {
  return fetchOf(importFetch(config), {
    followRedirects: false,
    maxBytes: SSO_ANSWER_BYTES,
    timeoutMs: SSO_TIMEOUT_MS,
  });
}

function providerTxt(config: Config) {
  const operator = operatorOf(config);
  return (name: string) => egressResolveTxt(name, operator);
}

// A company domain with no challenge record is a name that answers "no such record"; only that reads as empty, so a
// resolver that failed never lapses a verified domain.
function domainTxt(config: Config) {
  const operator = operatorOf(config);
  return (name: string) => egressResolveTxt(name, operator, { absentIsEmpty: true });
}

const builtInManifestList = () => createRegistry(builtInManifests).manifests;

function builtInProviders(): Record<string, HealthProvider> {
  const adapters = createBuiltInAdapters();
  return Object.fromEntries(
    createRegistry(builtInManifests).manifests.map((manifest) => {
      const adapter = adapters[manifest.id];
      if (!adapter) throw new Error(`no adapter is built in for provider "${manifest.id}"`);
      return [manifest.id, { manifest, adapter }];
    }),
  );
}

function appSettingsOf(config: Config) {
  return {
    webRoot: config.webRoot,
    mail: { from: config.mailFrom, dkimSelector: config.mailDkimSelector },
    releaseChannel: config.releaseChannel,
    statusToken: config.statusToken,
    runsWorker: config.role === "all",
    compose: config.compose,
    mediaWorkspaceMaxBytes: config.mediaWorkspaceMaxBytes,
    scratchDir: config.scratchDir,
    auditKeys: config.auditKeys,
    channels: {
      providers: builtInProviders(),
      fetch: refuseEgress(),
      fetchFor: providerFetch(config),
      resolveTxt: providerTxt(config),
      pepper: config.hmacPepper,
      previousPeppers: config.previousPeppers,
    },
  };
}

// The storage the api and the worker read, and the ledger kept beside it.
function openStores(config: Config["storage"], logger: Logger) {
  const storage = createStorageDriver(config, logger);
  const ledger = createLedgerDriver(config, logger);
  const multipart = config.driver === "s3" ? createS3Multipart(config) : undefined;
  const close = () => {
    storage.close?.();
    ledger.close?.();
    multipart?.close();
  };
  return { storage, ledger, multipart, close };
}

function storageOptions(
  storage: Config["storage"],
  logger: Logger,
): {
  storage: StorageDriver;
  ledger: StorageDriver;
  presigner?: S3Presigner;
  multipart?: S3Multipart;
} {
  const { close, multipart, ...opened } = openStores(storage, logger);
  const stores = { storage: { ...opened.storage, close }, ledger: opened.ledger };
  if (storage.driver !== "s3" || !multipart) return stores;
  return { ...stores, presigner: createS3Presigner(storage), multipart };
}

function createServerAuth(
  config: Config,
  publicOrigin: string,
  pools: { pool: AppPool; authPool: AppPool },
  logger: Logger,
) {
  return createAuth({
    publicOrigin,
    secret: config.sessionSecret.expose(),
    pepper: config.hmacPepper,
    previousPeppers: config.previousPeppers,
    keys: config.keys,
    db: createAuthDb(pools.authPool),
    pool: pools.authPool,
    appPool: pools.pool,
    fetch: boundEgress(config),
    githubFetch: githubEgress(config),
    ssoFetch: ssoEgress(config),
    clientMetadataFetch: importFetch(config),
    ssoOperator: operatorOf(config),
    ssoResolveTxt: domainTxt(config),
    // The two mail settings come together or not at all.
    mailConfigured: config.smtpUrl !== undefined,
    logger,
  });
}

function apiPools(config: Config, logger: Logger) {
  const url = databaseUrlOf(config, "app").expose();
  const label = labelPepper(config.hmacPepper);
  const pool = createAppPool(
    url,
    (error) => logger.error({ err: error }, "database pool error"),
    undefined,
    "shoutory-api",
    label,
  );
  const authPool = createAppPool(
    databaseUrlOf(config, "auth").expose(),
    (error) => logger.error({ err: error }, "auth database pool error"),
    undefined,
    "shoutory-api",
    label,
  );
  return { url, pool, authPool };
}

interface ServerRoleRunning extends Stoppable {
  readonly port: number;
  readonly copy: CopyReporter;
}

// The server stops taking connections first, and the hub ends every open stream: a server waits for every open
// request, and a stream never ends by itself.
const stoppingServer = (server: RunningServer, hub: EventHub) => ({
  port: server.port,
  drain: () => closeTogether([() => server.close(), () => hub.close()]),
});

const PERMISSION_DENIED = "42501";

// A role that may not read the migration record is the wrong role for its variable.
async function assertReadable(pool: Parameters<typeof assertMigrationsApplied>[0], variable: string) {
  try {
    await assertMigrationsApplied(pool);
  } catch (error) {
    if ((error as { code?: string }).code !== PERMISSION_DENIED) throw error;
    const hint = `${variable} connects with a database role that cannot read the schema; check the role it names`;
    throw new Error(hint, { cause: error });
  }
}

async function startServer(
  config: Config,
  logger: Logger,
  composition: Composition | undefined,
  identity: CopyIdentity,
): Promise<ServerRoleRunning> {
  const { url: appUrl, pool, authPool } = apiPools(config, logger);
  const requests = createRequestMinutes();
  const copy = createCopyReporter({ ...identity, pool, logger, requests, manifests: builtInManifestList() });
  let opened: StorageDriver | undefined;
  let events: EventHub | undefined;
  try {
    await assertReadable(pool, "SHOUTORY_DATABASE_URL_APP");
    assertKeyIdsLoaded(await sealedKeyIds(pool), config.keys);
    const publicOrigin = config.publicOrigin;
    if (publicOrigin === undefined) throw new Error("SHOUTORY_PUBLIC_ORIGIN is required");
    const auth = createServerAuth(config, publicOrigin, { pool, authPool }, logger);
    // The library starts asynchronously; a bad configuration refuses the start here, not on the first request.
    await auth.library.$context;
    await upsertCliClient(authPool, publicOrigin);
    const stores = { ...storageOptions(config.storage, logger), ...apiEgress(config) };
    opened = stores.storage;
    // The profile picture is decoded in this process, so its scratch folder is swept here as the worker sweeps its own.
    await sweepScratch(config.scratchDir);
    const hub = createEventHub({ pool, listenUrl: appUrl, logger, now: Date.now });
    events = hub;
    const app = createApp({
      publicOrigin,
      trustedProxies: config.trustedProxies,
      pool,
      keys: config.keys,
      logger,
      auth,
      events: hub,
      requests,
      ...stores,
      ...appSettingsOf(config),
      ...(composition === undefined ? {} : { routes: composition.routes }),
      ...(composition?.originPolicy === undefined ? {} : { originPolicy: composition.originPolicy }),
    });
    // A bucket has no size to say, and asking it costs calls.
    copy.measures({ storage: config.storage.driver === "fs" ? stores.storage : undefined });
    // A copy that runs a worker too says so only once the worker runs.
    await copy.report("api");
    const server = await listen(app.fetch, config.port, config.host);
    logger.info({ port: server.port, role: config.role }, "listening");
    const end = () => {
      stores.storage.close?.();
      return settleThenEnd(() => requestLogSettled(app), [pool, authPool]);
    };
    return { copy, end, ...stoppingServer(server, hub) };
  } catch (error) {
    await copy.signOff();
    opened?.close?.();
    // A failing close must not hide why the start failed.
    await Promise.all([events?.close(), pool.end(), authPool.end()]).catch((endError: unknown) =>
      logger.error({ err: endError }, "database pool did not close"),
    );
    throw error;
  }
}

// Answers the ffmpeg version, or nothing where video is off.
async function checkVideoTools(config: Config, logger: Logger): Promise<string | undefined> {
  if (config.videoTools === undefined) {
    const variables = ["SHOUTORY_FFPROBE_PATH", "SHOUTORY_FFMPEG_PATH"];
    logger.info({ variables }, "video is off: the variables are not set");
    return undefined;
  }
  await checkFfprobePath(config.videoTools.ffprobe);
  return checkFfmpegPath(config.videoTools.ffmpeg);
}

function workerPools(config: Config, logger: Logger, onConnect: (client: AppConnection) => Promise<void>) {
  const url = databaseUrlOf(config, "worker").expose();
  const label = labelPepper(config.hmacPepper);
  const pool = createAppPool(
    url,
    (error) => logger.error({ err: error }, "worker database pool error"),
    WORKER_POOL_MAX,
    "shoutory-worker",
    async (client) => {
      await label(client);
      await onConnect(client);
    },
  );
  return { url, pool };
}

// What the worker is given besides its connections: the settings of this process and the storage it opened.
function workerSettings(
  config: Config,
  env: NodeJS.ProcessEnv,
  { storage, ledger, multipart }: ReturnType<typeof openStores>,
  originPolicy: Composition["originPolicy"],
) {
  const mail = {
    originPolicy,
    keys: config.keys,
    pepper: config.hmacPepper,
    previousPeppers: config.previousPeppers,
    smtpUrl: config.smtpUrl,
    from: config.mailFrom,
    marketingFrom: config.mailMarketingFrom,
    publicOrigin: config.publicOrigin,
  };
  return {
    mail,
    auditEnv: env,
    ledger,
    media: {
      storage,
      scratchDir: config.scratchDir,
      ...(config.storage.driver === "fs" ? { partsRoot: config.storage.dataDir } : {}),
      ...(multipart ? { multipart } : {}),
      ...(config.mediaScan.mode === "warn" ? { scan: createClamdScan(config.mediaScan) } : {}),
      ...(config.videoTools === undefined ? {} : { video: config.videoTools }),
    },
    adapters: createBuiltInAdapters(),
    fetchFor: providerFetch(config),
    resolveTxt: providerTxt(config),
    feedFetch: importFetch(config),
    importMedia: { getFile: importFetch(config), cap: config.mediaWorkspaceMaxBytes ?? null },
    targetFetch: targetEgress(config),
    webhookEgress: webhookEgress(config),
    sso: { resolveTxt: domainTxt(config), fetch: ssoEgress(config), operator: operatorOf(config) },
  };
}

interface WorkerCopy {
  readonly role: "worker" | "all";
  readonly identity: CopyIdentity;
  /** The server's reporter, where this process serves the API too: a process reports as one copy. */
  readonly shared?: CopyReporter;
  /** Builds the links the worker's mails carry, where a composition gives its own. */
  readonly originPolicy?: OriginPolicy | undefined;
}

interface WorkerRoleRunning extends Stoppable {
  readonly copy: CopyReporter;
  readonly lost: Gated["lost"];
}

async function startWorkerRole(
  config: Config,
  logger: Logger,
  env: NodeJS.ProcessEnv,
  { role, identity, shared, originPolicy }: WorkerCopy,
): Promise<WorkerRoleRunning> {
  const gate = createRestoreGate(logger);
  const { url, pool } = workerPools(config, logger, gate.onConnect);
  const copy = shared ?? createCopyReporter({ ...identity, pool, logger, manifests: builtInManifestList() });
  let stores: ReturnType<typeof openStores> | undefined;
  let health: WorkerPort | undefined;
  try {
    stores = openStores(config.storage, logger);
    const settings = workerSettings(config, env, stores, originPolicy);
    await assertReadable(pool, "SHOUTORY_DATABASE_URL_WORKER");
    assertKeyIdsLoaded(await sealedKeyIds(pool), config.keys);
    const storage = config.storage.driver === "fs" ? stores.storage : undefined;
    copy.measures({ storage, ffmpeg: await checkVideoTools(config, logger) });
    const start = async () => {
      const connections = { connectionString: url, pool, logger, workerId: identity.id };
      const started = await startWorker({ ...connections, ...settings });
      // Only a copy whose worker runs says it has one; one that cannot say so fails its start.
      await copy.report(role).catch(async (error: unknown) => {
        await started.close();
        throw error;
      });
      logger.info({ role }, "worker started");
      return started;
    };
    // Opened first: a worker that waits on a restored copy still answers. A process that serves the API has both there.
    if (role === "worker") health = await workerPort(config, pool, stores.ledger, logger);
    const worker = await gate.start({ pool, ledger: stores.ledger, logger, start });
    return {
      lost: worker.lost,
      copy,
      drain: () => worker.close(),
      end: async () => {
        await health?.close();
        stores?.close();
        await pool.end();
      },
    };
  } catch (error) {
    // A shared copy is the server's, which signs it off.
    if (!shared) await copy.signOff();
    stores?.close();
    await Promise.all([health?.close(), pool.end()]).catch((endError: unknown) =>
      logger.error({ err: endError }, "the health port or the worker database pool did not close"),
    );
    throw error;
  }
}

const workerPort = (config: Config, pool: AppPool, ledger: StorageDriver, logger: Logger) =>
  openWorkerPort({
    pool,
    ledger,
    logger,
    keys: config.keys,
    port: config.workerHealthPort,
    host: config.host,
  });

async function startRole(
  config: Config,
  logger: Logger,
  env: NodeJS.ProcessEnv,
  composition: Composition | undefined,
): Promise<Started> {
  const identity = copyIdentity(config.instanceName);
  if (config.role === "worker") {
    const copy = { role: "worker", identity, originPolicy: composition?.originPolicy } as const;
    const worker = await startWorkerRole(config, logger, env, copy);
    return { worker: { lost: worker.lost, close: () => stopInOrder([worker], worker.copy) } };
  }
  const server = await startServer(config, logger, composition, identity);
  const { port, copy } = server;
  const closeServerOnly = () => stopInOrder([server], copy);
  if (config.role === "api") return { server: { port, close: closeServerOnly } };
  try {
    const originPolicy = composition?.originPolicy;
    const running = { role: "all", identity, shared: copy, originPolicy } as const;
    const worker = await startWorkerRole(config, logger, env, running);
    return {
      server: {
        port,
        lost: worker.lost,
        // Both stop at once: the worker stops fetching while the server finishes its requests, and one failing
        // never leaves the other running.
        close: () => stopInOrder([server, worker], copy),
      },
    };
  } catch (error) {
    await closeServerOnly().catch((closeError: unknown) =>
      logger.error({ err: closeError }, "server did not close"),
    );
    throw error;
  }
}

// With a key loader the whole environment is checked first, then the loader runs once and its operator policy is the
// one the process keeps.
async function configOf(
  env: NodeJS.ProcessEnv,
  composition: Composition | undefined,
  loaded: LoadedRing,
): Promise<Config> {
  if (composition?.keys === undefined) return parseEnv(env);
  const rest = parseEnvWithoutKeys(env);
  const { keys, operator } = await loadKeyRing(env, composition.keys, rest.egressAllowCidrs, loaded);
  const config = { ...rest, keys };
  operators.set(config, operator);
  return config;
}

// Only a policy that exists is closed: a start that failed before anything used one has none. The logger is missing
// when it was the logger that failed to build.
async function stopAfterFailure(config: Config, logger: Logger | undefined, io: CliIo): Promise<void> {
  const operator = operators.get(config);
  try {
    await Promise.all([telemetry?.shutdown(), operator && closeEgress(operator)]);
  } catch (stopError) {
    if (logger) logger.error({ err: stopError }, "telemetry or egress did not shut down");
    else io.stderr("telemetry or egress did not shut down");
  }
}

async function start(
  env: NodeJS.ProcessEnv,
  io: CliIo,
  composition: Composition | undefined,
  loaded: LoadedRing,
): Promise<Started> {
  if (telemetryFailure) throw telemetryFailure;
  assertUtc(env);
  const config = await configOf(env, composition, loaded);
  let logger: Logger | undefined;
  let started: Started;
  try {
    logger = createLogger({
      secrets: collectSecrets(env, config.keys),
      stream: { write: (line) => io.stdout(line.trimEnd()) },
    });
    started = await startRole(config, logger, env, composition);
  } catch (error) {
    await stopAfterFailure(config, logger, io);
    throw error;
  }
  const running = "server" in started ? started.server : "worker" in started ? started.worker : undefined;
  // Telemetry stops after the role, inside the same bounded close, and also when the role's close failed.
  const close = async (): Promise<void> => {
    try {
      await running?.close();
    } finally {
      try {
        await closeEgress(operatorOf(config));
      } finally {
        await telemetry?.shutdown();
      }
    }
  };
  const role = { ...(running?.lost ? { lost: running.lost } : {}), close };
  return "server" in started ? { server: { port: started.server.port, ...role } } : { worker: role };
}

export async function main(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  io: CliIo,
  composition?: Composition,
): Promise<Started> {
  if (argv.length > 0) return { exitCode: await run(argv, env, io, composition) };
  const loaded: LoadedRing = {};
  try {
    return await start(env, io, composition, loaded);
  } catch (error) {
    const message = error instanceof Error ? error.message : "the process failed to start";
    io.stderr(String(createScrubber(collectSecrets(env, loaded.keys))(message)));
    return { exitCode: EXIT_FAILED };
  }
}

/**
 * The process wrapper: starts `main` on the real process and drains on SIGINT or SIGTERM.
 * @public
 */
export async function runProcess(composition?: Composition): Promise<void> {
  const io: CliIo = {
    stdout: (line) => void process.stdout.write(`${line}\n`),
    stderr: (line) => void process.stderr.write(`${line}\n`),
  };
  const started = await main(process.argv.slice(2), process.env, io, composition);
  if ("exitCode" in started) {
    process.exitCode = started.exitCode;
    return;
  }
  const running = "server" in started ? started.server : started.worker;
  // One guard for both signals: whichever arrives first drains, later ones are ignored.
  let failed = false;
  const onSignal = firstOnly(() => {
    void drain(() => running.close()).then((outcome) => {
      if (outcome.code !== 0) io.stderr(`shutdown ended without finishing: ${outcome.reason}`);
      // A request that never ends keeps the event loop alive: the exit is explicit.
      process.exit(failed ? EXIT_FAILED : outcome.code);
    });
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, onSignal);
  // A worker that stopped itself on a restored database ends the process, so its supervisor sees a failure.
  void running.lost?.then(() => {
    failed = true;
    onSignal();
  });
}

/** True when this file is the one node was started on; real paths, so a symlinked start still matches. */
function isEntry(): boolean {
  const started = process.argv[1];
  return started !== undefined && realpathSync(started) === realpathSync(fileURLToPath(import.meta.url));
}

if (isEntry()) {
  void runProcess();
}
