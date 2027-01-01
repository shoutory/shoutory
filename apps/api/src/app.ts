import { getConnInfo } from "@hono/node-server/conninfo";
import { OpenAPIHono } from "@hono/zod-openapi";
import { type AiHostPort, aiHosts } from "@shoutory/core/ai/host-port";
import { type AuditKeys, parseAuditKeys } from "@shoutory/core/audit/signing";
import type { SealedSecret } from "@shoutory/core/crypto";
import { type Entitlements, entitlements as selfHost } from "@shoutory/core/entitlements";
import { defaultOriginPolicy, type OriginPolicy } from "@shoutory/core/http/origin-policy";
import type { KeyProvider } from "@shoutory/core/keys";
import type { StorageDriver } from "@shoutory/core/storage";
import type { AppPool } from "@shoutory/db/pool";
import type { AdapterContext } from "@shoutory/provider-sdk/adapter";
import type { Manifest } from "@shoutory/provider-sdk/manifest";
import type { Context, ErrorHandler, MiddlewareHandler } from "hono";
import { secureHeaders } from "hono/secure-headers";
import type { z } from "zod";
import { AI_CALL_LIMITS } from "./ai/call.js";
import { aiFetchFor } from "./ai/egress.js";
import type { AiOptions } from "./ai/options.js";
import type { AuthService } from "./auth/auth.js";
import { registerAuthRoutes } from "./auth/mount.js";
import { mountOAuthMetadata } from "./auth/oauth-provider/endpoints.js";
import { type ConnectService, createConnectService } from "./channels/connect.js";
import { createCredentialService } from "./channels/credentials.js";
import { createHealthChecker, type HealthProvider } from "./channels/health.js";
import { pictureKeeper } from "./channels/picture.js";
import { SecretConnect } from "./channels/secret-connect.js";
import { errorResponse, Refusal, toRefusal } from "./errors/refusal.js";
import type { FeedFetch } from "./feeds/read.js";
import { appSeesJobTables, registerHealth } from "./health/health.js";
import { registerStatus } from "./health/status-route.js";
import { type App, type AppEnv, initRoutes, type RouteRegister, registerFor } from "./http/define-route.js";
import { faultOf } from "./http/input-fault.js";
import type { ShortenerFetch } from "./links/shortener.js";
import { type Logger, logRequest } from "./logging/logger.js";
import { registerMcp } from "./mcp/server.js";
import type { ImportFetch } from "./media/fetch.js";
import type { TargetFetchFor } from "./notify/targets/send.js";
import { registerDiscovery } from "./public/discovery.js";
import { createCursorCodec } from "./public/v1/pagination.js";
import type { EventHub } from "./realtime/hub.js";
import { RestoreCheck, restoreGuard } from "./restore/guard.js";
import { registerAdmin } from "./routes/admin/admin.js";
import { registerCopies } from "./routes/admin/copies.js";
import { registerAdminLifecycle } from "./routes/admin/lifecycle.js";
import { type MailSettings, registerMailChecks } from "./routes/admin/mail.js";
import { registerAdminMe } from "./routes/admin/me.js";
import { registerMonitoring } from "./routes/admin/monitoring.js";
import { registerNotice } from "./routes/admin/notice.js";
import { registerPlatformNumbers } from "./routes/admin/platform-numbers.js";
import { registerStorageCheck } from "./routes/admin/storage-check.js";
import { registerSystem } from "./routes/admin/system.js";
import { registerAiWriting } from "./routes/ai/copilot.js";
import { registerOrganizationAiKeys } from "./routes/ai/organization-keys.js";
import { registerOrganizationAiServers } from "./routes/ai/organization-servers.js";
import { registerWorkspaceAiKeys } from "./routes/ai/workspace-keys.js";
import { registerWorkspaceAiSettings } from "./routes/ai/workspace-settings.js";
import { registerAllClients } from "./routes/all-clients/all-clients.js";
import { registerAgentPolicies } from "./routes/api-keys/agent-policies.js";
import { registerApiKeys } from "./routes/api-keys/api-keys.js";
import { registerApprovalPolicy } from "./routes/approval/policy.js";
import { registerApprovalRequests } from "./routes/approval/requests.js";
import { type AuditRouteDeps, registerAudit } from "./routes/audit/audit.js";
import { registerCalendar } from "./routes/calendar/calendar.js";
import { type ChannelCheck, registerChannelPicture, registerChannels } from "./routes/channels/channels.js";
import { registerComments } from "./routes/comments/comments.js";
import { registerConnect } from "./routes/connect/connect.js";
import { registerWorkspaceContext } from "./routes/context/context.js";
import { registerRequestLog } from "./routes/developers/request-log.js";
import { registerEvergreen } from "./routes/evergreen/evergreen.js";
import { registerHelpers } from "./routes/helpers/helpers.js";
import { registerMentions } from "./routes/helpers/mentions.js";
import { registerImports } from "./routes/imports/imports.js";
import { registerInstance } from "./routes/instance.js";
import { registerInvitations } from "./routes/invitations/invitations.js";
import { registerLabelling } from "./routes/labels/attach.js";
import { registerShortenerConfig } from "./routes/links/shortener-config.js";
import { registerUtmPresets } from "./routes/links/utm-presets.js";
import { registerUserAvatar } from "./routes/me/avatar.js";
import { registerMeData } from "./routes/me/data.js";
import { registerUserLocale } from "./routes/me/locale.js";
import { registerPrincipal } from "./routes/me/principal.js";
import { registerMedia, sandboxDownloads } from "./routes/media/media.js";
import { registerUploadLinkRead } from "./routes/media/upload-link.js";
import { registerMembers } from "./routes/members/members.js";
import { registerNotices } from "./routes/notices/notices.js";
import { registerNotificationPreferences } from "./routes/notices/preferences.js";
import { registerNotificationTargets } from "./routes/notices/targets.js";
import { registerConnectedApps } from "./routes/oauth/connected-apps.js";
import { registerOAuthApps } from "./routes/oauth-apps/oauth-apps.js";
import { registerOperations } from "./routes/operations/operations.js";
import { registerBranding } from "./routes/organizations/branding.js";
import { registerOrganizationDeletion } from "./routes/organizations/deletion.js";
import { registerOrganizationMembers } from "./routes/organizations/members.js";
import { registerOrganizations } from "./routes/organizations/organization.js";
import { registerSso } from "./routes/organizations/sso.js";
import { type CommentChallenge, registerPortalComments } from "./routes/portal/comments.js";
import { registerPortalContacts } from "./routes/portal/contacts.js";
import { registerPortalMedia } from "./routes/portal/media.js";
import { registerPortalOpen } from "./routes/portal/open.js";
import { registerPortalReview } from "./routes/portal/review.js";
import { registerBoard } from "./routes/posts/board.js";
import { registerPosts } from "./routes/posts/posts.js";
import { registerPostsCsv } from "./routes/posts/posts-csv.js";
import { registerProviderMetadata } from "./routes/provider-metadata/provider-metadata.js";
import { registerProviders } from "./routes/providers/providers.js";
import { registerQueuePost } from "./routes/queues/queue-post.js";
import { registerQueues } from "./routes/queues/queues.js";
import { registerRecurrence } from "./routes/recurrence/recurrence.js";
import { registerRestoreHold } from "./routes/restore-hold/restore-hold.js";
import { registerRoles } from "./routes/roles/roles.js";
import { registerRss } from "./routes/rss/rss.js";
import { registerShareBranding, registerShareBrandingLogo } from "./routes/share/branding.js";
import { registerShareLinks } from "./routes/share/links.js";
import { registerShareOpen } from "./routes/share/open.js";
import { registerShareMedia, registerSharePreview } from "./routes/share/preview.js";
import { registerShareView } from "./routes/share/view.js";
import { registerToday } from "./routes/today/today.js";
import { registerUnsubscribe } from "./routes/unsubscribe.js";
import { registerWebhookDeliveries } from "./routes/webhooks/deliveries.js";
import { registerWebhookEndpoints } from "./routes/webhooks/endpoints.js";
import { registerWorkspaceDataLifecycle } from "./routes/workspaces/data-lifecycle.js";
import { registerEntitlements } from "./routes/workspaces/entitlements.js";
import { registerWorkspaces } from "./routes/workspaces/workspace.js";
import { clientAddressResolver } from "./security/client-address.js";
import { inlineScriptSource, readShell, registerStatic } from "./static/static.js";
import type { S3Multipart, S3Presigner } from "./storage/s3-driver.js";
import type { RequestMinutes } from "./telemetry/requests.js";
import type { WebhookEgress } from "./webhooks/address.js";

export interface AppOptions {
  /** The exact origin the web app is served from; CSRF compares `Origin` with it. */
  readonly publicOrigin: string;
  /** Judges request origins and builds link bases; absent, only `publicOrigin` is allowed and every link uses it. */
  readonly originPolicy?: OriginPolicy;
  /** CIDR ranges of the reverse proxies whose `X-Forwarded-For` is believed; empty trusts nobody. */
  readonly trustedProxies: readonly string[];
  readonly pool: AppPool;
  /** The key ring: `/readyz` is not ready while a sealed row names a key it does not hold. */
  readonly keys: KeyProvider;
  /** True when this process runs the worker too: `/readyz` then also asks for the job tables. */
  readonly runsWorker?: boolean;
  /** The shipped compose file runs this server, so the Monitoring page can give lines to copy. */
  readonly compose?: boolean;
  /** The token `/statusz` is read with; absent, the app has no such address. */
  readonly statusToken?: SealedSecret | undefined;
  readonly logger: Logger;
  readonly auth: AuthService;
  readonly now?: () => number;
  /** How long one MCP tool may take; absent, the length the server sets itself. */
  readonly mcpDeadlineMs?: number;
  /** Asked when a client has used up their comments, to let one more through; absent, the answer is no. */
  readonly commentChallenge?: CommentChallenge;
  /** The live-update hub of the process; absent, the app has no event stream route. */
  readonly events?: EventHub;
  /** Where the answered requests are counted; absent, none is. */
  readonly requests?: RequestMinutes;
  readonly storage?: StorageDriver;
  /** Where the restore records are kept; absent, the app never checks for a restored database. */
  readonly ledger?: StorageDriver;
  /** The public keys audit heads are verified against; absent, a signed day cannot be verified. */
  readonly auditKeys?: AuditKeys | undefined;
  /** Signs upload URLs (the S3 driver only); absent, the app has no register or complete routes for uploads. */
  readonly presigner?: S3Presigner;
  /** The server side of S3 multipart uploads (the S3 driver only); absent, a file above 64 MiB is refused. */
  readonly multipart?: S3Multipart;
  /** The egress fetch of the import of media by URL (a user URL under the operator policy); absent, there is no import route. */
  readonly mediaImportFetch?: ImportFetch;
  /** The egress fetch the feed routes read a feed address with at save time (a user URL under the operator policy); absent, there are no feed routes. */
  readonly feedFetch?: FeedFetch;
  /** The egress fetch the link shortener is called with (a member-chosen URL under the operator policy); absent, there are no shortener routes and no link is shortened. */
  readonly shortenerFetch?: ShortenerFetch;
  /** What AI calls leave through; absent, there are no AI routes. */
  readonly ai?: AiOptions;
  /** Whether an organization may add a model server of its own; absent, every one may. */
  readonly aiHosts?: AiHostPort;
  /** The egress fetch of the team-chat targets, bound to the host of each kind; absent, there are no target routes. */
  readonly targetFetch?: TargetFetchFor;
  /** The egress of the webhook endpoints: the one client, the save-time lookup and the operator's allowlist; absent, there are no webhook routes. */
  readonly webhooks?: WebhookEgress;
  /** The most bytes one workspace may store; absent, no cap. */
  readonly mediaWorkspaceMaxBytes?: number | undefined;
  /** The folder the profile picture decoder works in; with `storage`, the app has the profile picture routes. */
  readonly scratchDir?: string | undefined;
  readonly webRoot?: string | undefined;
  readonly releaseChannel?: string;
  readonly mail?: MailSettings;
  readonly entitlements?: Entitlements;
  /** Adds routes after the core ones; each goes through the same session, CSRF, body limit and error shape. */
  readonly routes?: (register: RouteRegister) => void;
  readonly channels?: {
    readonly providers: Readonly<Record<string, HealthProvider>>;
    readonly fetch: typeof fetch;
    /**
     * The egress client bound to the one instance host a channel stored, for a provider whose accounts live on
     * user-chosen servers; absent, every provider's calls use `fetch`.
     */
    readonly fetchFor?: (manifest: Manifest, instanceHost: string | undefined) => typeof fetch;
    /** Reads the TXT records of a name under the operator's egress policy; absent, an adapter cannot resolve names. */
    readonly resolveTxt?: AdapterContext["resolveTxt"];
    readonly pepper: SealedSecret;
    readonly previousPeppers?: readonly SealedSecret[];
  };
}

const auditDeps = (options: AppOptions): AuditRouteDeps => ({
  storage: options.storage,
  keys: options.auditKeys ?? parseAuditKeys({}),
  now: options.now ?? Date.now,
  ipHmac: options.auth.ipHmac,
});

interface ChannelServices {
  readonly check: ChannelCheck;
  readonly connect: ConnectService;
  readonly secrets: SecretConnect;
}

const cursorsOf = (options: AppOptions) =>
  createCursorCodec({ keys: options.keys, now: options.now ?? Date.now });

function channelServices(options: AppOptions): ChannelServices | undefined {
  const { channels } = options;
  if (!channels) return undefined;
  const now = () => new Date();
  const { providers, pepper, fetchFor, resolveTxt } = channels;
  const credentials = createCredentialService({
    pool: options.pool,
    keys: options.keys,
    pepper,
    fetch: channels.fetch,
    fetchFor,
    resolveTxt,
    now,
    logger: options.logger,
    providers,
  });
  const checker = createHealthChecker({ credentials, now });
  const { storage, mediaImportFetch: getFile, scratchDir, pool, logger } = options;
  const keepPicture = storage && pictureKeeper({ pool, storage, getFile, credentials, logger, scratchDir });
  const connect = createConnectService({
    keepPicture,
    pool: options.pool,
    keys: options.keys,
    fetch: channels.fetch,
    ...(fetchFor === undefined ? {} : { fetchFor }),
    resolveTxt,
    now,
    publicOrigin: options.publicOrigin,
    providers,
    credentials,
    checker,
    logger: options.logger,
  });
  const secrets = new SecretConnect({
    pool: options.pool,
    keys: options.keys,
    pepper,
    previousPeppers: channels.previousPeppers,
    fetch: channels.fetch,
    ...(fetchFor === undefined ? {} : { fetchFor }),
    resolveTxt,
    now,
    providers,
    credentials,
    connect,
  });
  return { check: { checker, providers, credentials }, connect, secrets };
}

const SELF = ["'self'"];
// React Aria inserts two `<style>` elements with fixed text (a press and a scroll lock). The page allows exactly those
// texts by hash; the contract test recomputes both from the installed package, so an upgrade that changes one fails.
const INJECTED_STYLE_HASHES = [
  "'sha256-38RhXrc7EdReTKsOm23ZPOCUgniTUUcjky8QOOrQx6o='",
  "'sha256-gYiS/BvZvRcK27JIXTuwhZ3hs2+VJ1X+2gUlE+farlg='",
];
const cspFor = (scriptSources: string[], uploadOrigins: readonly string[]) => ({
  defaultSrc: SELF,
  scriptSrc: scriptSources,
  styleSrc: [...SELF, ...INJECTED_STYLE_HASHES],
  imgSrc: ["'self'", "data:", "blob:"],
  // With S3 storage the browser sends a file straight to the storage; files are still read through this server.
  connectSrc: [...SELF, ...uploadOrigins],
  objectSrc: ["'none'"],
  baseUri: ["'none'"],
  formAction: SELF,
  frameAncestors: ["'none'"],
});

// API, sign-in and MCP calls only: not the web app's files, and not the probes.
const isCounted = (path: string) => path.startsWith("/api/") || path === "/mcp";

function countRequest(c: Context<AppEnv>, requests: RequestMinutes, startedAt: number): void {
  if (!isCounted(c.req.path)) return;
  // A stream is answered when it opens: how long it then stays open says nothing about the server.
  const stream = c.res.headers.get("content-type")?.startsWith("text/event-stream") === true;
  requests.count(c.res.status, stream ? undefined : performance.now() - startedAt);
}

function requestContext({ logger, requests, publicOrigin }: AppOptions): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const requestId = crypto.randomUUID();
    c.set("requestId", requestId);
    c.set("publicOrigin", publicOrigin);
    const startedAt = performance.now();
    await next();
    if (requests) countRequest(c, requests, startedAt);
    c.res.headers.set("X-Request-Id", requestId);
    logRequest(logger.child({ requestId }), { method: c.req.method, url: c.req.url, status: c.res.status });
  };
}

/** The peer address comes from the socket; `X-Forwarded-For` counts only behind a trusted proxy. */
function clientContext(trusted: readonly string[]): MiddlewareHandler<AppEnv> {
  const resolve = clientAddressResolver(trusted);
  return async (c, next) => {
    const peer = getConnInfo(c).remote.address ?? "";
    c.set("clientAddress", resolve(peer, [c.req.header("x-forwarded-for") ?? ""]));
    await next();
  };
}

const failureHandler =
  (logger: Logger): ErrorHandler<AppEnv> =>
  (error, c) => {
    const refusal = toRefusal(error);
    if (refusal.code === "internal_error" || refusal.code === "service_unavailable") {
      logger.error(
        { requestId: c.get("requestId"), code: refusal.code, details: refusal.details, err: error },
        "request failed",
      );
    }
    return errorResponse(c, refusal);
  };

// What the load balancer, the orchestrator and the operator's monitor ask.
function registerProbes(app: App, options: AppOptions, restore: RestoreCheck | undefined): void {
  const { pool, keys, ledger, auth, logger, statusToken: token } = options;
  const jobsInstalled = options.runsWorker ? () => appSeesJobTables(pool) : undefined;
  registerHealth(app, { pool, keys, ledger, restore, jobsInstalled });
  const manifests = manifestsOf(options);
  registerStatus(app, { pool, manifests, ledger, restore, auth, logger, token, now: options.now });
}

const manifestsOf = ({ channels }: AppOptions) =>
  Object.values(channels?.providers ?? {}).map(({ manifest }) => manifest);

function registerAdminRoutes(
  app: App,
  providers: Readonly<Record<string, HealthProvider>>,
  options: AppOptions,
): void {
  const { pool, ledger, logger, now: clock } = options;
  registerAdmin(app, options.auth);
  registerAdminMe(app);
  registerNotice(app, options.auth);
  const { storage, compose = false } = options;
  const mailSetUp = options.auth.mailConfigured;
  registerMonitoring(app, { pool, ledger, logger, clock, providers, storage, compose, mailSetUp });
  registerCopies(app, options.auth, { pool, logger, manifests: manifestsOf(options) });
  registerPlatformNumbers(app);
  registerSystem(app, options.pool, options.releaseChannel ?? "stable");
  registerMailChecks(app, options.auth, options.mail ?? { from: undefined, dkimSelector: undefined });
  if (options.storage) registerStorageCheck(app, options.auth, options.storage);
  registerLifecycleRoutes(app, options);
}

function registerPlanningRoutes(
  app: App,
  providers: Readonly<Record<string, HealthProvider>>,
  options: AppOptions,
  originPolicy: OriginPolicy,
): void {
  const links = options.shortenerFetch
    ? { fetch: options.shortenerFetch, keys: options.keys, logger: options.logger }
    : undefined;
  registerPosts(app, providers, { ...options, links });
  registerPostsCsv(app);
  registerMcp(app, {
    providers,
    mediaCap: options.mediaWorkspaceMaxBytes ?? null,
    links,
    ipHmac: options.auth.ipHmac,
    now: () => new Date(options.now?.() ?? Date.now()),
    imports: options.storage !== undefined && options.mediaImportFetch !== undefined,
    ownOrigins: [new URL(options.publicOrigin).origin, ...(options.presigner?.origins ?? [])],
    mcpDeadlineMs: options.mcpDeadlineMs,
  });
  registerQueues(app, providers, options);
  registerWorkspaceContext(app, providers, options);
  registerQueuePost(app, providers, { ...options, links });
  registerRecurrence(app, providers, options);
  registerLabelling(app, options);
  registerImports(app, providers, options);
  registerRss(app, options);
  registerEvergreen(app, providers, options);
  registerApprovalPolicy(app, options.auth);
  registerApprovalRequests(app, options.auth, providers);
  registerAgentPolicies(app, options.auth, options.now ?? Date.now);
  registerPortalOpen(app, options.auth, options.pool, originPolicy);
  registerShareOpen(app, options.auth, options.pool);
  registerShareView(app, options.pool);
  registerSharePreview(app, options.auth, options.pool, providers, options.commentChallenge);
  registerShareBranding(app, options.pool);
  registerShareLinks(app, providers, originPolicy);
  registerPortalContacts(app, options.auth, originPolicy);
  registerPortalReview(app, options.auth, options.pool, providers, options.logger);
  registerPortalComments(app, options.auth, options.pool, options.commentChallenge);
  registerComments(app, providers, options);
  registerHelpers(app, providers, options);
  registerUtmPresets(app, options);
  registerAllClients(app, providers);
  if (options.shortenerFetch) {
    registerShortenerConfig(app, { ...options, shortenerFetch: options.shortenerFetch });
  }
  registerNotificationPreferences(app);
  if (options.targetFetch) {
    registerNotificationTargets(app, { ...options, targetFetch: options.targetFetch });
  }
  if (options.webhooks) {
    registerWebhookEndpoints(app, {
      keys: options.keys,
      auth: options.auth,
      ipHmac: options.auth.ipHmac,
      egress: options.webhooks,
    });
    registerWebhookDeliveries(app, { ipHmac: options.auth.ipHmac });
  }
}

/** Who says whether a model server may be added; absent where no AI route is registered. */
const serverPort = (options: AppOptions) => (options.ai ? (options.aiHosts ?? aiHosts) : undefined);

function registerAiRoutes(app: App, options: AppOptions): void {
  const hosts = serverPort(options);
  if (!options.ai || !hosts) return;
  const deps = { ai: options.ai, hosts, keys: options.keys, ipHmac: options.auth.ipHmac };
  registerWorkspaceAiKeys(app, deps);
  registerWorkspaceAiSettings(app, deps);
  registerOrganizationAiKeys(app, deps);
  registerOrganizationAiServers(app, deps);
  const fetchFor = aiFetchFor(options.ai, AI_CALL_LIMITS);
  registerAiWriting(app, {
    call: { pool: options.pool, keys: options.keys, fetchFor, logger: options.logger },
    networks: options.channels?.providers ?? {},
  });
}

function registerStorageRoutes(
  app: App,
  providers: Readonly<Record<string, HealthProvider>>,
  options: AppOptions,
): void {
  const { storage } = options;
  if (!storage) return;
  registerMedia(app, { storage, providers }, options, () => new Date(options.now?.() ?? Date.now()));
  registerPortalMedia(app, options.pool, storage);
  registerShareMedia(app, options.pool, storage);
  registerShareBrandingLogo(app, options.pool, storage);
  registerChannelPicture(app, storage);
  const lifecycle = { auth: options.auth, now: options.now ?? Date.now, storage };
  registerWorkspaceDataLifecycle(app, lifecycle);
  registerMeData(app, lifecycle);
  if (options.scratchDir) registerUserAvatar(app, storage, options.scratchDir);
}

// Who is asking, and then, with a ledger, whether traffic waits while a restore's replay is due. The requests, the probe
// and the status address share the check returned.
function guardTraffic(app: App, { pool, ledger, logger, trustedProxies }: AppOptions) {
  app.use("*", clientContext(trustedProxies));
  if (!ledger) return undefined;
  const deps = { pool, ledger, logger };
  const check = new RestoreCheck(deps);
  app.use("*", restoreGuard(deps, check));
  return check;
}

// Deleting an organization and the operator's users and workspaces; the data export and erasure routes need storage.
function registerLifecycleRoutes(app: App, options: AppOptions): void {
  const lifecycle = { auth: options.auth, now: options.now ?? Date.now };
  registerOrganizationDeletion(app, lifecycle);
  registerAdminLifecycle(app, lifecycle);
}

function registerAccessRoutes(app: App, auth: AppOptions["auth"]): void {
  registerPrincipal(app, auth);
  registerUserLocale(app);
  registerMembers(app, auth.ipHmac);
  registerRoles(app, auth);
  registerApiKeys(app, auth);
  registerConnectedApps(app, auth);
  registerUploadLinkRead(app, auth.keyDigest);
  registerOAuthApps(app, auth);
  registerRequestLog(app);
}

function initRouteState(app: App, options: AppOptions): OriginPolicy {
  const originPolicy = options.originPolicy ?? defaultOriginPolicy(options.publicOrigin);
  const { publicOrigin, auth, pool, logger } = options;
  initRoutes(app, publicOrigin, auth, pool, logger, originPolicy, cursorsOf(options), options.now);
  return originPolicy;
}

// The part, the field and the rule are named: neither the Zod error nor any key or value the client sent. The
// validator hands what was sent to this hook beside a failed result.
function refuseInput(
  result: { success: boolean; target: string; data?: unknown; error?: z.ZodError },
  _c: unknown,
): void {
  if (result.success || !result.error) return;
  throw new Refusal("validation_failed", "input failed validation", {
    details: { target: result.target, ...faultOf(result.error, result.data) },
  });
}

export function createApp(options: AppOptions): App {
  // Read once, first: a shell that cannot be hashed refuses the start, and the copy hashed here is the one served.
  const shell = options.webRoot ? readShell(options.webRoot) : undefined;
  const scriptSources = shell === undefined ? SELF : [...SELF, inlineScriptSource(shell)];
  const app = new OpenAPIHono<AppEnv>({ defaultHook: refuseInput });
  const originPolicy = initRouteState(app, options);
  app.use("*", requestContext(options));
  sandboxDownloads(app); // before secureHeaders: it sets the page policy after the handler, this must come after it
  const contentSecurityPolicy = cspFor(scriptSources, options.presigner?.origins ?? []);
  app.use("*", secureHeaders({ contentSecurityPolicy, xFrameOptions: "DENY" }));
  const restore = guardTraffic(app, options);
  app.onError(failureHandler(options.logger));
  registerProbes(app, options, restore);
  registerAuthRoutes(app, options.auth);
  mountOAuthMetadata(app, options.auth);
  registerOrganizations(app, options.auth, serverPort(options));
  registerWorkspaces(app, options.auth);
  const channelRoutes = channelServices(options);
  registerChannels(app, options.auth.ipHmac, channelRoutes?.check);
  const providers = channelRoutes?.check.providers ?? {};
  registerPlanningRoutes(app, providers, options, originPolicy);
  registerCalendar(app, providers, options);
  registerToday(app, options.now ?? Date.now);
  registerBoard(app, providers, options);
  if (channelRoutes) registerConnect(app, options.auth, channelRoutes);
  if (channelRoutes) registerMentions(app, channelRoutes.check);
  registerProviders(app, providers, options.publicOrigin, options.now ?? Date.now);
  registerProviderMetadata(app, providers, options.publicOrigin, {
    ...options,
    now: options.now ?? Date.now,
  });
  registerEntitlements(app, options.entitlements ?? selfHost);
  registerAiRoutes(app, options);
  registerInvitations(app, options.auth);
  registerAccessRoutes(app, options.auth);
  registerOrganizationMembers(app, options.auth, options.logger);
  registerSso(app, options.auth);
  registerBranding(app, options.auth, options.mail ?? { from: undefined, dkimSelector: undefined });
  registerOperations(app, options.auth.ipHmac, providers, () => new Date(options.now?.() ?? Date.now()));
  registerRestoreHold(app, options.auth.ipHmac);
  registerAudit(app, auditDeps(options));
  registerNotices(app);
  registerUnsubscribe(app, options.auth, options.pool);
  registerInstance(app, options.pool, options.now ?? Date.now, options.auth);
  registerAdminRoutes(app, providers, options);
  registerStorageRoutes(app, providers, options);
  registerLast(app, options, shell);
  return app;
}

function registerLast(app: App, options: AppOptions, shell: string | undefined): void {
  options.routes?.(registerFor(app));
  registerDiscovery(app);
  app.notFound((c) => errorResponse(c, new Refusal("not_found", "no such route")));
  // Last, so a route added before it is never shadowed by the shell.
  if (options.webRoot) registerStatic(app, options.webRoot, shell);
}
