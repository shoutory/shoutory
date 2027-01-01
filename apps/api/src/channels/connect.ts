import { randomBytes } from "node:crypto";
import {
  digestOfState,
  type FlowObject,
  flowObjectSchema,
  issuerAccepted,
  newState,
  pkcePair,
  providerErrorText,
} from "@shoutory/core/connect/flow";
import { normalizeInstanceHost } from "@shoutory/core/connect/host";
import { type Aad, FORMAT_VERSION, open, SALT_BYTES, SealedSecret, seal } from "@shoutory/core/crypto";
import type { KeyProvider } from "@shoutory/core/keys";
import { isReasonCode, type ReasonCode } from "@shoutory/core/reasons/catalog";
import { type TenantCtx, type TenantTx, withTenant } from "@shoutory/db/context";
import type { AppPool } from "@shoutory/db/pool";
import type {
  AdapterContext,
  AppCredentials,
  ConnectAdapter,
  IdentityInput,
  RevokeInput,
} from "@shoutory/provider-sdk/adapter";
import { type Manifest, scopeSetOf } from "@shoutory/provider-sdk/manifest";
import type {
  AccountIdentity,
  ProviderResult,
  ReadLimit,
  RefreshedCredential,
} from "@shoutory/provider-sdk/result";
import { snapshotOf } from "@shoutory/provider-sdk/snapshot";
import { z } from "zod";
import { definerRefusal } from "../errors/definer-refusal.js";
import { Refusal } from "../errors/refusal.js";
import type { Scoped } from "../http/define-route.js";
import type { Logger } from "../logging/logger.js";
import { type PortalSession, withPortal } from "../portal/session.js";
import { type CredentialService, deadlineFetch, ensureSalt, expiryOf, sealedParams } from "./credentials.js";
import type { HealthChecker, HealthProvider } from "./health.js";
import { type AppKey, readApp, UnopenableApp, writeApp } from "./instance-app.js";
import type { KeepPicture } from "./picture.js";
import { ensureProviderApp, readProviderApp } from "./provider-app.js";
import { storedLimits } from "./stored-limits.js";

export interface ConnectDeps {
  readonly pool: AppPool;
  readonly keys: KeyProvider;
  readonly fetch: typeof fetch;
  readonly fetchFor?: (manifest: Manifest, instanceHost: string | undefined) => typeof fetch;
  readonly resolveTxt?: AdapterContext["resolveTxt"];
  readonly now: () => Date;
  readonly publicOrigin: string;
  readonly providers: Readonly<Record<string, HealthProvider>>;
  readonly credentials: CredentialService;
  readonly checker: HealthChecker;
  readonly logger: Logger;
  /** Absent where there is no storage: no picture is kept then. */
  readonly keepPicture?: KeepPicture | undefined;
}

export function redirectUriOf(publicOrigin: string, providerId: string, instanceHost?: string): string {
  const base = `${publicOrigin}/api/v1/connect/${providerId}/callback`;
  if (instanceHost === undefined) return base;
  return `${base}?${new URLSearchParams({ instance_host: instanceHost })}`;
}

const flowAadOf = (workspaceId: string, flowId: string): Aad => ({
  formatVersion: FORMAT_VERSION,
  scopeId: workspaceId,
  ownerId: flowId,
  credentialKind: "oauth_flow",
  generation: 1,
});

export interface StartInput {
  readonly workspaceId: string;
  readonly providerId: string;
  readonly instanceHost?: string | undefined;
  readonly channelId?: string | undefined;
  readonly loginHint?: string | undefined;
}

interface CallbackQuery {
  readonly code?: string | undefined;
  readonly state?: string | undefined;
  readonly iss?: string | undefined;
  readonly error?: string | undefined;
  readonly error_description?: string | undefined;
  readonly instance_host?: string | undefined;
}

interface FinishBase {
  readonly providerId: string;
  readonly query: CallbackQuery;
  readonly requestId: string;
  readonly ipHmac: Buffer;
  /** Set when the callback is a client's, through a connect link: the session of the device that started it. */
  readonly link?: PortalSession;
}

export interface FinishInput extends FinishBase {
  readonly userId: string;
}

export interface LinkFinishInput extends FinishBase {
  readonly link: PortalSession;
}

type Outcome =
  | { readonly kind: "connected"; readonly channelId: string; readonly renewed?: boolean }
  | { readonly kind: "start_again" | "not_accepted" | "refused" | "failed" | "link_flow" }
  | { readonly kind: "provider_error"; readonly message: string }
  | { readonly kind: "wrong_account"; readonly channelId?: string };

export type ConnectOutcome = Outcome & { readonly workspaceId?: string };

const bytes = z.instanceof(Buffer);
const flowRowSchema = z.object({
  flow_id: z.string(),
  workspace_id: z.string(),
  channel_id: z.string().nullable(),
  instance_host: z.string().nullable(),
  request_uri: z.string().nullable(),
  format_version: z.number().int(),
  key_id: z.string(),
  iv: bytes,
  ciphertext: bytes,
  auth_tag: bytes,
  wrap_iv: bytes,
  wrap_tag: bytes,
  wrapped_dek: bytes,
  expected_account: z.string().nullable().optional(),
});
type FlowRow = z.infer<typeof flowRowSchema>;

interface Granted {
  readonly credential: RefreshedCredential;
  readonly identity: AccountIdentity;
  readonly limits?: Readonly<Record<string, ReadLimit>> | undefined;
  readonly object: FlowObject;
  /** What ends the grant at the provider when the connect is then refused. */
  readonly grant: RevokeInput;
}

interface GrantFailure {
  readonly step: string;
  readonly errorClass: string;
  readonly providerCode?: string | undefined;
  readonly refusedApp?: string | undefined;
  /** The account is not the one the agency expected; the grant was ended at the provider. */
  readonly wrongAccount?: true;
}

// The handle the agency typed and the one the provider answers are compared without case and without a leading @.
const handleOf = (handle: string): string => handle.trim().replace(/^@/, "").toLowerCase();
// With no account expected any account is fine; with one, a provider that names no handle fails closed.
const isExpected = (expected: string | null | undefined, handle: string | undefined): boolean =>
  expected == null || (handle !== undefined && handleOf(handle) === handleOf(expected));

// The limits an instance states replace the manifest's documented ones of the same name.
const snapshotWithLimits = <S extends { readonly limits: Readonly<Record<string, ReadLimit>> }>(
  snapshot: S,
  limits: Readonly<Record<string, ReadLimit>> | undefined,
): S => (limits === undefined ? snapshot : { ...snapshot, limits: { ...snapshot.limits, ...limits } });

// A provider that connects from a pasted secret has no authorization to start or to finish.
type OAuthConnect = ConnectAdapter & Required<Pick<ConnectAdapter, "authorize" | "exchangeCode">>;
const isOAuth = (connect: ConnectAdapter | undefined): connect is OAuthConnect =>
  connect?.authorize !== undefined && connect.exchangeCode !== undefined;

type StartAnswer = { authorize_url: string };
type InTx = <T>(write: boolean, run: (tx: TenantTx) => Promise<T>) => Promise<T>;
// The app to use, or the client id a new one takes the place of.
interface StoredApp {
  readonly app?: AppCredentials;
  readonly replaces?: string;
}
interface AppStep {
  readonly key: AppKey;
  readonly provider: HealthProvider;
  readonly connect: ConnectAdapter;
}

// The reasons an instance can be refused with, each fixed: an answer names no host, address or class (no port scanner).
const INSTANCE_REASONS: ReadonlySet<string> = new Set(["instance_unsupported", "address_not_allowed"]);

// A provider's own refusal codes mapped to the fixed reasons the person is shown: a handle that names no account, a
// server that cannot take part. The reason names nothing of what was typed.
const CODE_REASONS: Readonly<Record<string, ReasonCode>> = {
  login_invalid: "account_not_found",
  handle_unresolved: "account_not_found",
  handle_mismatch: "account_not_found",
  handle_ambiguous: "account_not_found",
  auth_server_unsupported: "instance_unsupported",
  did_unsupported: "instance_unsupported",
};

const instanceRefused = (reason: ReasonCode) =>
  new Refusal("unprocessable_content", `instance refused: ${reason}`, { details: { reason } });

// Each failure keeps its class, so the person is told whether to fix the host, wait, or try again later.
function refusalOf(result: ProviderResult | undefined): Refusal {
  const reason = result?.providerCode;
  // The provider's word is read by the catalogue: one it does not know is not passed on.
  if (isReasonCode(reason) && INSTANCE_REASONS.has(reason)) return instanceRefused(reason);
  const mapped =
    reason !== undefined && Object.hasOwn(CODE_REASONS, reason) ? CODE_REASONS[reason] : undefined;
  if (mapped !== undefined) return instanceRefused(mapped);
  if (result?.errorClass === "rate_limited") {
    const wait = result.retryAfterMs;
    return new Refusal("too_many_requests", "the instance limited the registration of the app", {
      details: { reason: "instance_rate_limited" },
      ...(wait === undefined ? {} : { retryAfterSeconds: Math.max(1, Math.ceil(wait / 1000)) }),
    });
  }
  if (result?.errorClass === "permanent" || result?.errorClass === "auth_revoked") {
    return instanceRefused("instance_refused");
  }
  return new Refusal("service_unavailable", "the instance did not answer the registration of the app", {
    details: { reason: "instance_unreachable" },
  });
}

const appKeyOf = (at: Omit<AppKey, "scopes">, manifest: Manifest): AppKey => ({
  ...at,
  scopes: scopeSetOf(manifest),
});

const hostRefusal = (reason: "host_invalid" | "host_mismatch") =>
  new Refusal("unprocessable_content", `instance host refused: ${reason}`, { details: { reason } });

function hostOf(typed: string | undefined): string | undefined {
  if (typed === undefined) return undefined;
  const host = normalizeInstanceHost(typed);
  if (host === undefined) throw hostRefusal("host_invalid");
  return host;
}

const CHANNEL_HOST =
  "SELECT instance_host FROM app.channels WHERE id = $1 AND workspace_id = $2 AND provider_id = $3";

// A reconnect of an instance channel runs on the host the channel was connected on: the person need not type it again,
// and a different typed host would rebind the channel to another instance's account.
async function reconnectHostOf(scoped: Scoped, input: StartInput, connect: ConnectAdapter) {
  const typed = hostOf(input.instanceHost);
  const { channelId } = input;
  if (!connect.registerApp || channelId === undefined) return typed;
  const found = await scoped(false, (tx) =>
    tx.query(CHANNEL_HOST, [channelId, input.workspaceId, input.providerId]),
  );
  const stored = found.rows[0]?.instance_host;
  if (typeof stored !== "string") throw new Refusal("not_found", "no such channel");
  if (typed !== undefined && typed !== stored) throw hostRefusal("host_mismatch");
  return stored;
}

// What the flow kept for the exchange: the key the token is bound to, the issuer, the pushed request and the hint.
function boundTo(object: FlowObject, requestUri: string | null) {
  return {
    ...(object.dpop_private_jwk === undefined
      ? {}
      : { dpopKey: new SealedSecret(JSON.stringify(object.dpop_private_jwk)) }),
    ...(object.issuer === undefined ? {} : { issuer: object.issuer }),
    ...(requestUri === null ? {} : { requestUri }),
    ...(object.login_hint === undefined ? {} : { loginHint: object.login_hint }),
  };
}

const errorClassOf = (error: unknown): string => (error instanceof Error ? error.name : "unknown");

// What is stored for a granted account: its identity on the flow's host and the tokens the provider gave.
function storedOf(flow: FlowRow, step: { input: FinishBase; granted: Granted }, now: Date) {
  const { credential, identity, object } = step.granted;
  const { accessToken, refreshToken, expiresInSeconds } = credential;
  const dpopKey =
    credential.dpopPrivateJwk === undefined
      ? object.dpop_private_jwk
      : JSON.parse(credential.dpopPrivateJwk.expose());
  const issuer = credential.issuer ?? object.issuer;
  return {
    identity: {
      providerId: step.input.providerId,
      ...identity,
      instanceHost: flow.instance_host ?? identity.instanceHost,
    },
    tokens: {
      access_token: accessToken.expose(),
      ...(refreshToken === undefined ? {} : { refresh_token: refreshToken.expose() }),
      ...(dpopKey === undefined ? {} : { dpop_private_jwk: dpopKey }),
      ...(issuer === undefined ? {} : { issuer }),
    },
    accessExpiresAt: expiryOf(now, expiresInSeconds),
  };
}

const PUT_FLOW =
  "SELECT app.oauth_flow_put($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)";
const TAKE_FLOW = "SELECT * FROM app.oauth_flow_take($1, $2, $3, $4, $5)";
const TAKE_LINK_FLOW = "SELECT * FROM app.connect_link_take($1, $2, $3, $4, $5, $6, $7)";
const linkFactsSchema = z.object({
  provider_id: z.string(),
  instance_host: z.string().nullable(),
  expires_at: z.date(),
  created_by: z.uuid(),
});
const saltSchema = z.object({ salt: bytes });
const makerOf = (userId: string): TenantCtx => ({ principalKind: "user", principalId: userId });
const RECORD_HEALTH = "SELECT app.channel_health_record($1, $2, $3, $4, $5, $6, $7, $8, $9)";
const START_AGAIN = new Set(["consumed", "expired"]);
const connectedFlowSchema = z.object({ workspace_id: z.uuid(), channel_id: z.uuid() });

export class ConnectService {
  readonly #deps: ConnectDeps;

  constructor(deps: ConnectDeps) {
    this.#deps = deps;
  }

  // Own keys only: a provider id from the path is never looked up on the prototype.
  #providerOf(providerId: string): HealthProvider | undefined {
    return Object.hasOwn(this.#deps.providers, providerId) ? this.#deps.providers[providerId] : undefined;
  }

  #contextOf(manifest: Manifest, host: string | undefined): AdapterContext {
    return {
      fetch: deadlineFetch(this.#deps.fetchFor?.(manifest, host) ?? this.#deps.fetch),
      now: this.#deps.now,
      resolveTxt: this.#deps.resolveTxt,
    };
  }

  // A stored app the loaded keys cannot open is one to replace, like an app the instance forgot.
  async #openStoredApp(inTx: InTx, key: AppKey): Promise<StoredApp> {
    try {
      const app = await inTx(false, (tx) => readApp(tx, this.#deps.keys, key));
      return app ? { app } : {};
    } catch (error) {
      if (!(error instanceof UnopenableApp)) throw error;
      const { providerId, workspaceId } = key;
      this.#deps.logger.warn(
        { event: "credential_unusable", providerId, workspace: workspaceId, kind: "provider_instance_app" },
        "the stored app cannot be opened and is replaced",
      );
      return { replaces: error.clientId };
    }
  }

  // Registering is an outbound call, so no transaction is open. When another connect stored an app first, this one's
  // is dropped and the winner's read; `replaces` names the client id an instance no longer knows.
  async #appOf(inTx: InTx, step: AppStep, replaces?: string): Promise<AppCredentials> {
    const { key, provider, connect } = step;
    const { keys } = this.#deps;
    const found: StoredApp = replaces === undefined ? await this.#openStoredApp(inTx, key) : { replaces };
    if (found.app) return found.app;
    const redirectUri = redirectUriOf(this.#deps.publicOrigin, key.providerId, key.instanceHost);
    const context = this.#contextOf(provider.manifest, key.instanceHost);
    const registered = await connect.registerApp?.(context, { instanceHost: key.instanceHost, redirectUri });
    if (!registered?.ok || !registered.app) throw refusalOf(registered);
    const mine = registered.app;
    if (await inTx(true, (tx) => writeApp(tx, keys, key, mine, found.replaces ?? null))) return mine;
    const winner = await inTx(false, (tx) => readApp(tx, keys, key));
    if (!winner)
      throw new Refusal("conflict", "the stored app of the instance changed while it was registered");
    return winner;
  }

  // The app of the whole instance is made on first use, by whichever connect comes first.
  async #providerApp(scoped: InTx, input: StartInput, provider: HealthProvider, connect: ConnectAdapter) {
    const { keys } = this.#deps;
    const stored = await scoped(false, (tx) =>
      readProviderApp(tx, keys, input.providerId, input.workspaceId),
    );
    if (stored) return stored;
    const redirectUri = redirectUriOf(this.#deps.publicOrigin, input.providerId);
    const context = this.#contextOf(provider.manifest, undefined);
    const registered = await connect.registerApp?.(context, { redirectUri });
    if (!registered?.ok || !registered.app) throw refusalOf(registered);
    const made = { ...registered.app, redirectUri };
    return scoped(true, (tx) => ensureProviderApp(tx, keys, input.providerId, input.workspaceId, made));
  }

  async #startApp(scoped: InTx, input: StartInput, provider: HealthProvider, connect: ConnectAdapter) {
    if (!connect.registerApp) return undefined;
    if (connect.appKind === "provider") return this.#providerApp(scoped, input, provider, connect);
    if (input.instanceHost === undefined)
      throw new Refusal("validation_failed", "the provider needs an instance host");
    const { workspaceId, providerId, instanceHost } = input;
    const key = appKeyOf({ workspaceId, providerId, instanceHost }, provider.manifest);
    return this.#appOf((write, run) => scoped(write, (tx) => run(tx)), { key, provider, connect });
  }

  async start(scoped: Scoped, typed: StartInput): Promise<StartAnswer> {
    const provider = this.#providerOf(typed.providerId);
    const connect = provider?.adapter.connect;
    if (!provider || !isOAuth(connect)) throw new Refusal("not_found", "no connect for the provider");
    // A closed workspace refuses before any call to the provider: entering it to write is the check, and writes nothing.
    await scoped(true, () => Promise.resolve(), { writesNothing: true });
    const input = { ...typed, instanceHost: await reconnectHostOf(scoped, typed, connect) };
    const started = await this.#authorizeFlow(scoped, input, provider, connect);
    return this.#putFlow(scoped, input, started);
  }

  // The provider may push the request, an outbound call, so it runs before the flow is stored and no transaction is open.
  async #authorizeFlow(inTx: InTx, input: StartInput, provider: HealthProvider, connect: OAuthConnect) {
    const app = await this.#startApp(inTx, input, provider, connect);
    const { state, digest } = newState();
    const { verifier, challenge } = pkcePair();
    const context = this.#contextOf(provider.manifest, input.instanceHost);
    const ask = (using: AppCredentials | undefined) =>
      connect.authorize(context, {
        state,
        codeChallenge: challenge,
        redirectUri: redirectUriOf(this.#deps.publicOrigin, input.providerId, input.instanceHost),
        ...(input.instanceHost === undefined ? {} : { instanceHost: input.instanceHost }),
        ...(input.loginHint === undefined ? {} : { loginHint: input.loginHint }),
        ...(using === undefined ? {} : { app: using }),
      });
    let answer = await ask(app);
    // An instance that no longer knows the app says so here: a new one takes its place, once, in the same press.
    if (!("url" in answer) && answer.providerCode === "invalid_client" && app) {
      const renewed = await this.#renewedApp(inTx, { input, provider, connect }, app.clientId);
      if (renewed) answer = await ask(renewed);
    }
    if (!("url" in answer)) throw refusalOf(answer);
    const object: FlowObject = {
      code_verifier: verifier,
      ...(answer.dpopKey === undefined ? {} : { dpop_private_jwk: JSON.parse(answer.dpopKey.expose()) }),
      ...(answer.issuer === undefined ? {} : { issuer: answer.issuer }),
      ...(input.loginHint === undefined ? {} : { login_hint: input.loginHint }),
    };
    return { url: answer.url, flow: { digest, object, requestUri: answer.requestUri } };
  }

  // Only an instance's own app is made anew; an app of a whole provider is not replaced.
  async #renewedApp(
    inTx: InTx,
    step: { input: StartInput; provider: HealthProvider; connect: ConnectAdapter },
    refused: string,
  ): Promise<AppCredentials | undefined> {
    const { input, provider, connect } = step;
    if (connect.appKind === "provider" || input.instanceHost === undefined) return undefined;
    const { workspaceId, providerId, instanceHost } = input;
    const key = appKeyOf({ workspaceId, providerId, instanceHost }, provider.manifest);
    return this.#appOf((write, run) => inTx(write, (tx) => run(tx)), { key, provider, connect }, refused);
  }

  // The flow and the answer of the request's key are stored in one transaction.
  async #putFlow(
    scoped: Scoped,
    input: StartInput,
    started: {
      url: string;
      flow: { digest: Buffer; object: FlowObject; requestUri: string | undefined };
    },
  ): Promise<StartAnswer> {
    const { flow } = started;
    const store = async (tx: TenantTx): Promise<StartAnswer> => {
      const salt = await ensureSalt(tx, input.workspaceId);
      // The flow id is read first: the owner the sealed object is bound to is the id the row will carry.
      const flowId = String((await tx.query("SELECT uuidv7() AS id")).rows[0]?.id);
      const aad = flowAadOf(input.workspaceId, flowId);
      const stored = seal(JSON.stringify(flowObjectSchema.parse(flow.object)), aad, this.#deps.keys, salt);
      try {
        await tx.query(PUT_FLOW, [
          flowId,
          input.workspaceId,
          input.providerId,
          flow.digest,
          input.channelId ?? null,
          input.instanceHost ?? null,
          ...sealedParams(stored),
          flow.requestUri ?? null,
        ]);
      } catch (error) {
        throw definerRefusal(error) ?? error;
      }
      return { authorize_url: started.url };
    };
    return scoped(true, store, { answer: true });
  }

  async #linkFacts(session: PortalSession) {
    try {
      const found = await withPortal(this.#deps.pool, session, (tx) =>
        tx.query("SELECT * FROM app.connect_link_facts($1)", [session.workspaceId]),
      );
      const facts = linkFactsSchema.parse(found.rows[0]);
      const provider = this.#providerOf(facts.provider_id);
      const connect = provider?.adapter.connect;
      if (!provider || !isOAuth(connect)) throw new Refusal("not_found", "no connect for the provider");
      return { facts, provider, connect };
    } catch (error) {
      // A link its maker can no longer manage reads as an ended one, exactly as a revoked link does.
      if (definerRefusal(error)?.code === "not_found")
        throw new Refusal("unauthenticated", "no live session");
      throw definerRefusal(error) ?? error;
    }
  }

  /** What the page of a connect link shows: the provider it connects, the host it fixes and when it ends. */
  async linkPage(session: PortalSession) {
    const { facts, provider } = await this.#linkFacts(session);
    return {
      providerId: facts.provider_id,
      name: provider.manifest.displayName,
      instanceHost: facts.instance_host,
      expiresAt: facts.expires_at,
    };
  }

  // The provider's app, the workspace salt and the flow's sealed object are read or made with the authority of the member
  // who made the link, so a link works only while that member can still manage channels. The flow itself is stored by
  // the link's own definer under the link's session, bound to the device that asked.
  async startLink(session: PortalSession): Promise<string> {
    const { facts, provider, connect } = await this.#linkFacts(session);
    const input: StartInput = {
      workspaceId: session.workspaceId,
      providerId: facts.provider_id,
      instanceHost: facts.instance_host ?? undefined,
    };
    const inTx: InTx = (_write, run) => withTenant(this.#deps.pool, makerOf(facts.created_by), run);
    const started = await this.#authorizeFlow(inTx, input, provider, connect);
    await this.#beginLinkFlow(session, input, started.flow);
    return started.url;
  }

  async #beginLinkFlow(
    session: PortalSession,
    input: StartInput,
    flow: { digest: Buffer; object: FlowObject; requestUri: string | undefined },
  ): Promise<void> {
    try {
      await withPortal(this.#deps.pool, session, async (tx) => {
        const salted = await tx.query("SELECT app.connect_link_salt($1, $2) AS salt", [
          input.workspaceId,
          randomBytes(SALT_BYTES),
        ]);
        const salt = saltSchema.parse(salted.rows[0]).salt;
        const flowId = String((await tx.query("SELECT uuidv7() AS id")).rows[0]?.id);
        const aad = flowAadOf(input.workspaceId, flowId);
        const stored = seal(JSON.stringify(flowObjectSchema.parse(flow.object)), aad, this.#deps.keys, salt);
        await tx.query(
          "SELECT app.connect_link_begin($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)",
          [
            input.workspaceId,
            flowId,
            session.device,
            flow.digest,
            ...sealedParams(stored),
            flow.requestUri ?? null,
          ],
        );
      });
    } catch (error) {
      throw definerRefusal(error) ?? error;
    }
  }

  async finishLink(input: LinkFinishInput): Promise<ConnectOutcome> {
    const provider = this.#providerOf(input.providerId);
    const connect = provider?.adapter.connect;
    if (!provider || !isOAuth(connect)) return { kind: "refused" };
    const { facts } = await this.#linkFacts(input.link);
    const taken = await this.#takeLink(input);
    if ("kind" in taken) return taken;
    const outcome = await this.#complete(makerOf(facts.created_by), taken, { provider, connect, input });
    return { ...outcome, workspaceId: taken.workspace_id };
  }

  async finish(input: FinishInput): Promise<ConnectOutcome> {
    const provider = this.#providerOf(input.providerId);
    const connect = provider?.adapter.connect;
    if (!provider || !isOAuth(connect)) return { kind: "refused" };
    const principal = { principalKind: "user", principalId: input.userId } as const;
    const taken = await this.#take(principal, input);
    if ("kind" in taken) return taken;
    const outcome = await this.#complete(principal, taken, { provider, connect, input });
    return { ...outcome, workspaceId: taken.workspace_id };
  }

  async #complete(
    principal: TenantCtx,
    taken: FlowRow,
    step: { provider: HealthProvider; connect: OAuthConnect; input: FinishBase },
  ): Promise<Outcome> {
    const { provider, connect, input } = step;
    const { query } = input;
    const progress = { step: "unseal" };
    let object: FlowObject;
    try {
      object = await this.#flowObjectOf(principal, taken);
    } catch (error) {
      return this.#failed(input.providerId, progress.step, errorClassOf(error));
    }
    // An error answer carries the issuer too (RFC 9207 section 2, https://www.rfc-editor.org/rfc/rfc9207#section-2,
    // read 2026-11-24), so a forged error from another server is refused before its text is shown. A provider that finds
    // its server at the start has no fixed issuer: the one its flow kept is the one the callback must carry.
    if (!issuerAccepted(connect.issuer ?? object.issuer, query.iss)) return { kind: "refused" };
    if (query.error !== undefined) {
      return { kind: "provider_error", message: providerErrorText(query.error_description ?? query.error) };
    }
    if (query.code === undefined) return this.#failed(input.providerId, "callback", "none");
    try {
      const granted = await this.#grant(principal, taken, {
        provider,
        connect,
        code: query.code,
        input,
        progress,
        object,
      });
      if (!("credential" in granted)) {
        return granted.wrongAccount
          ? { kind: "wrong_account" }
          : this.#grantFailed(principal, taken, { provider, connect, input }, granted);
      }
      progress.step = "store";
      return await this.#store(principal, taken, { provider, input, granted });
    } catch (error) {
      // After the take the flow is spent, so nothing thrown from here is a fault of the request: a flow object that cannot
      // be opened (a rotated key, a damaged row) and any other failure alike end as a failed connect.
      return this.#failed(input.providerId, progress.step, errorClassOf(error));
    }
  }

  #failed(providerId: string, step: string, errorClass: string): Outcome {
    this.#deps.logger.warn({ event: "connect_failed", providerId, step, errorClass }, "connect failed");
    return { kind: "failed" };
  }

  // The one step of the callback that may refuse: the flow is spent here, whatever comes next.
  async #take(principal: TenantCtx, input: FinishInput): Promise<FlowRow | ConnectOutcome> {
    const { query } = input;
    const answer = await withTenant(this.#deps.pool, principal, (tx) =>
      tx.query(TAKE_FLOW, [
        digestOfState(query.state ?? ""),
        input.providerId,
        query.instance_host ?? null,
        input.requestId,
        input.ipHmac,
      ]),
    );
    const outcome = String(answer.rows[0]?.outcome);
    if (outcome === "link_flow") return { kind: "link_flow" };
    // A network may answer one Authorize twice: the same member is led to the channel the first answer connected.
    if (outcome === "connected") {
      const made = connectedFlowSchema.parse(answer.rows[0]);
      return { kind: "connected", channelId: made.channel_id, workspaceId: made.workspace_id };
    }
    if (outcome !== "ok") return { kind: START_AGAIN.has(outcome) ? "start_again" : "refused" };
    return flowRowSchema.parse(answer.rows[0]);
  }

  // The same take for a client's flow, on the device that started it: only the link's own definer can spend it.
  async #takeLink(input: LinkFinishInput): Promise<FlowRow | ConnectOutcome> {
    const { link, query } = input;
    const answer = await withPortal(this.#deps.pool, link, (tx) =>
      tx.query(TAKE_LINK_FLOW, [
        link.workspaceId,
        link.device,
        digestOfState(query.state ?? ""),
        input.providerId,
        query.instance_host ?? null,
        input.requestId,
        input.ipHmac,
      ]),
    ).catch((error: unknown) => {
      throw definerRefusal(error) ?? error;
    });
    const outcome = String(answer.rows[0]?.outcome);
    if (outcome !== "ok") return { kind: START_AGAIN.has(outcome) ? "start_again" : "refused" };
    return flowRowSchema.parse(answer.rows[0]);
  }

  async #flowObjectOf(principal: TenantCtx, flow: FlowRow): Promise<FlowObject> {
    const salt = await withTenant(this.#deps.pool, principal, (tx) => ensureSalt(tx, flow.workspace_id));
    const stored = {
      formatVersion: flow.format_version,
      keyId: flow.key_id,
      iv: flow.iv,
      ciphertext: flow.ciphertext,
      tag: flow.auth_tag,
      wrapIv: flow.wrap_iv,
      wrapTag: flow.wrap_tag,
      wrappedDek: flow.wrapped_dek,
    };
    const plain = open(stored, flowAadOf(flow.workspace_id, flow.flow_id), this.#deps.keys, salt).expose();
    return flowObjectSchema.parse(JSON.parse(plain));
  }

  async #storedApp(
    principal: TenantCtx,
    flow: FlowRow,
    step: { connect: ConnectAdapter; providerId: string },
  ) {
    if (!step.connect.registerApp) return undefined;
    if (step.connect.appKind === "provider") {
      const app = await withTenant(this.#deps.pool, principal, (tx) =>
        readProviderApp(tx, this.#deps.keys, step.providerId, flow.workspace_id),
      );
      if (!app) throw new Error("the provider has no stored app");
      return app;
    }
    if (flow.instance_host === null) throw new Error("the flow of an instance provider has no instance host");
    const provider = this.#providerOf(step.providerId);
    if (!provider) throw new Error("the flow names a provider that is not registered");
    const at = {
      workspaceId: flow.workspace_id,
      providerId: step.providerId,
      instanceHost: flow.instance_host,
    };
    const key = appKeyOf(at, provider.manifest);
    const app = await withTenant(this.#deps.pool, principal, (tx) => readApp(tx, this.#deps.keys, key));
    if (!app) throw new Error("the instance has no stored app");
    return app;
  }

  // The code exchange and the account read, outside any transaction: nothing here holds a database connection.
  async #grant(
    principal: TenantCtx,
    flow: FlowRow,
    step: {
      provider: HealthProvider;
      connect: OAuthConnect;
      code: string;
      input: FinishBase;
      progress: { step: string };
      object: FlowObject;
    },
  ): Promise<Granted | GrantFailure> {
    const { progress, connect, input, object } = step;
    const host = flow.instance_host ?? undefined;
    const context = this.#contextOf(step.provider.manifest, host);
    const hostPart = host === undefined ? {} : { instanceHost: host };
    const app = await this.#storedApp(principal, flow, { connect, providerId: input.providerId });
    const bound = boundTo(object, flow.request_uri);
    progress.step = "exchange";
    const exchanged = await connect.exchangeCode(context, {
      code: step.code,
      codeVerifier: new SealedSecret(object.code_verifier),
      redirectUri: redirectUriOf(this.#deps.publicOrigin, input.providerId, host),
      ...hostPart,
      ...(app === undefined ? {} : { app }),
      ...bound,
    });
    if (!exchanged.ok || !exchanged.credential) {
      return {
        step: "exchange",
        errorClass: exchanged.errorClass ?? "none",
        providerCode: exchanged.providerCode,
        refusedApp: app?.clientId,
      };
    }
    // An adapter that had to learn the account during the exchange keeps it: asking again could answer another one.
    progress.step = "identity";
    const held = {
      accessToken: exchanged.credential.accessToken,
      ...hostPart,
      ...(bound.dpopKey === undefined ? {} : { dpopKey: bound.dpopKey }),
    };
    const grant: RevokeInput = { ...held, ...(app && { app }) };
    const who = await this.#readAccount(context, step.provider, connect, { exchanged, held, grant });
    if (who === undefined) {
      this.#deps.logger.warn(
        { event: "connect_adapter_incomplete", providerId: input.providerId },
        "the provider names no account at the code exchange and has no account call",
      );
    }
    if (!who?.ok || !who.identity) {
      await this.#revokeUnused(context, step.provider, grant);
      return { step: "identity", errorClass: who === undefined ? "permanent" : (who.errorClass ?? "none") };
    }
    if (!isExpected(flow.expected_account, who.identity.handle)) {
      await this.#revokeUnused(context, step.provider, grant);
      return { step: "identity", errorClass: "none", wrongAccount: true };
    }
    this.#noteManifestLimits(input.providerId, who.limitsFromManifest);
    return { credential: exchanged.credential, identity: who.identity, limits: who.limits, object, grant };
  }

  // A read that throws leaves the grant as unused as one that names no account, so it is ended before the error goes on.
  async #readAccount(
    context: AdapterContext,
    provider: HealthProvider,
    connect: OAuthConnect,
    read: { exchanged: ProviderResult; held: IdentityInput; grant: RevokeInput },
  ): Promise<ProviderResult | undefined> {
    try {
      return read.exchanged.identity ? read.exchanged : await connect.identity?.(context, read.held);
    } catch (error) {
      await this.#revokeUnused(context, provider, read.grant);
      throw error;
    }
  }

  #noteManifestLimits(providerId: string, fields: readonly string[] | undefined): void {
    if (!fields?.length) return;
    this.#deps.logger.info(
      { event: "instance_limits_from_manifest", providerId, fields },
      "the instance left limits to the manifest",
    );
  }

  // A grant the provider made but this app cannot use is ended at the provider. A refusal is logged by class only and
  // changes nothing: the connect has already failed.
  async #revokeUnused(context: AdapterContext, provider: HealthProvider, grant: RevokeInput): Promise<void> {
    if (provider.adapter.revoke === undefined) return;
    try {
      await provider.adapter.revoke(context, grant);
    } catch (error) {
      this.#deps.logger.warn(
        { event: "connect_revoke_failed", providerId: provider.manifest.id, errorClass: errorClassOf(error) },
        "the provider did not end a grant this app cannot use",
      );
    }
  }

  // A grant a provider refused. An instance's server that does not accept the app or the code is said so, and an app it
  // no longer knows is replaced (compare-and-set on the refused client id); every other refusal is a failed connect.
  async #grantFailed(
    principal: TenantCtx,
    flow: FlowRow,
    step: { provider: HealthProvider; connect: OAuthConnect; input: FinishBase },
    failure: GrantFailure,
  ): Promise<Outcome> {
    const { input } = step;
    const failed = this.#failed(input.providerId, failure.step, failure.errorClass);
    const code = failure.providerCode;
    if (flow.instance_host === null || (code !== "invalid_client" && code !== "invalid_grant")) return failed;
    if (code === "invalid_grant" || failure.refusedApp === undefined) return { kind: "not_accepted" };
    const at = {
      workspaceId: flow.workspace_id,
      providerId: input.providerId,
      instanceHost: flow.instance_host,
    };
    const key = appKeyOf(at, step.provider.manifest);
    try {
      await this.#appOf(
        (_write, run) => withTenant(this.#deps.pool, principal, run),
        { key, ...step },
        failure.refusedApp,
      );
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return this.#failed(input.providerId, "renew_app", error.code);
    }
    return { kind: "not_accepted" };
  }

  async #store(
    principal: TenantCtx,
    flow: FlowRow,
    step: { provider: HealthProvider; input: FinishBase; granted: Granted },
  ): Promise<Outcome> {
    const now = this.#deps.now();
    const stored = storedOf(flow, step, now);
    try {
      // A client's connect waits for a member, so no health look is made until a member confirms it.
      if (step.input.link !== undefined) {
        const audit = { requestId: step.input.requestId, ipHmac: step.input.ipHmac };
        const linked = await this.#deps.credentials.connectViaLink({
          ...stored,
          session: step.input.link,
          audit,
        });
        if ("refused" in linked) {
          await this.#endGrant(flow, step);
          return { kind: "refused" };
        }
        await this.keepPicture(flow.workspace_id, linked.channelId, step.provider, stored.identity.avatar);
        return { kind: "connected", channelId: linked.channelId, renewed: linked.renewed };
      }
      const { channelId } = await this.#deps.credentials.connect({
        ...stored,
        principal,
        workspaceId: flow.workspace_id,
        reconnectChannelId: flow.channel_id ?? undefined,
        flowId: flow.flow_id,
        snapshot: snapshotWithLimits(snapshotOf(step.provider.manifest, now), step.granted.limits),
        audit: { requestId: step.input.requestId, ipHmac: step.input.ipHmac },
      });
      await this.recordHealthOnce(principal, flow.workspace_id, channelId, step.provider);
      await this.keepPicture(flow.workspace_id, channelId, step.provider, stored.identity.avatar);
      return { kind: "connected", channelId };
    } catch (error) {
      const code = definerRefusal(error)?.code;
      // A link that ended while the client was away refuses the store as it refuses every call.
      if (step.input.link !== undefined && code === "not_found") {
        await this.#endGrant(flow, step);
        return { kind: "refused" };
      }
      // The account is not the channel's and nothing was stored: a reconnect names the channel; a first connect has none.
      if (code === "conflict") {
        await this.#endGrant(flow, step);
        return flow.channel_id === null
          ? { kind: "refused" }
          : { kind: "wrong_account", channelId: flow.channel_id };
      }
      throw error;
    }
  }

  // The grant was made and a refusal means nothing is stored for it, so it is ended at the provider.
  #endGrant(flow: FlowRow, step: { provider: HealthProvider; granted: Granted }): Promise<void> {
    const context = this.#contextOf(step.provider.manifest, flow.instance_host ?? undefined);
    return this.#revokeUnused(context, step.provider, step.granted.grant);
  }

  // The account a connect just read is the whole word on its picture: one it names none for has none.
  async keepPicture(
    workspaceId: string,
    channelId: string,
    provider: HealthProvider,
    address: string | undefined,
  ): Promise<void> {
    await this.#deps.keepPicture?.({ workspaceId, channelId, provider, address: address ?? null });
  }

  // The channel is stored by now, so it is connected whatever the health look comes to: a failed look is logged and the
  // next health check records the health.
  async recordHealthOnce(
    principal: TenantCtx,
    workspaceId: string,
    channelId: string,
    provider: HealthProvider,
  ): Promise<void> {
    try {
      await this.#recordHealth(principal, workspaceId, channelId, provider);
    } catch (error) {
      const { logger } = this.#deps;
      const errorClass = errorClassOf(error);
      logger.warn(
        { event: "connect_health_unrecorded", workspaceId, channelId, errorClass },
        "the health of a new channel was not recorded",
      );
    }
  }

  // Looks at the channel's health, and again when the first look says failing: a revoked answer right after a connect
  // is confirmed before it is shown. The result is recorded with its check time.
  async #recordHealth(
    principal: TenantCtx,
    workspaceId: string,
    channelId: string,
    provider: HealthProvider,
  ) {
    const { checker, pool } = this.#deps;
    const stored = await withTenant(pool, principal, (tx) => storedLimits(tx, workspaceId, channelId));
    let reading = await checker.observe(workspaceId, channelId, provider, stored);
    if (reading.health === "failing")
      reading = await checker.observe(workspaceId, channelId, provider, stored);
    const { snapshot } = reading;
    await withTenant(pool, principal, (tx) =>
      tx.query(RECORD_HEALTH, [
        workspaceId,
        channelId,
        reading.health,
        snapshot.manifestDigest,
        snapshot.apiVersion,
        snapshot.sunsetAt,
        JSON.stringify(snapshot.capabilities),
        JSON.stringify(snapshot.limits),
        reading.refused,
      ]),
    );
  }
}

export const createConnectService = (deps: ConnectDeps): ConnectService => new ConnectService(deps);
