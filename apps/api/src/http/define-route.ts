import { AsyncLocalStorage } from "node:async_hooks";
import { createRoute, type OpenAPIHono } from "@hono/zod-openapi";
import { PERMISSIONS, type Permission } from "@shoutory/core/authz";
import type { AuthorizedScope } from "@shoutory/core/authz/scope";
import { expandScopes, type Scope } from "@shoutory/core/authz/scopes";
import type { ErrorCode } from "@shoutory/core/errors";
import type { OriginPolicy } from "@shoutory/core/http/origin-policy";
import { requestHash } from "@shoutory/core/idempotency/request-hash";
import type { TenantTx } from "@shoutory/db/context";
import {
  type OrganizationScope,
  type ScopeDenial,
  type ScopeRequest,
  type ScopeResult,
  withKeyScope,
  withOrganization,
  withScope,
  withUser,
} from "@shoutory/db/context/scope";
import type { AppPool } from "@shoutory/db/pool";
import type { Context, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { KeyDigests, ResolvedKey } from "../auth/api-key.js";
import {
  type BearerResolver,
  challengesOf,
  createBearerResolver,
  createDoorResolver,
  type Door,
  type DoorResolver,
  type GrantedWorkspace,
} from "../auth/oauth-provider/verify.js";
import type { AuthSession, SessionResolver } from "../auth/session-check.js";
import { definerRefusal } from "../errors/definer-refusal.js";
import { Refusal } from "../errors/refusal.js";
import type { Logger } from "../logging/logger.js";
import { type PortalSession, resolvePortal } from "../portal/session.js";
import { type Deprecation, markDeprecated } from "../public/v1/deprecation.js";
import {
  Answered,
  dataEnvelope,
  errorEnvelope,
  PageResult,
  pageBody,
  publicAnswer,
} from "../public/v1/envelope.js";
import { type Enter, type Mode, runIdempotent } from "../public/v1/idempotency.js";
import type { CursorCodec } from "../public/v1/pagination.js";
import {
  publicEdge,
  refuseUrlCredential,
  spendKey,
  spendSession,
  spendUser,
  spendValidate,
  unprovenEdge,
} from "../public/v1/pipeline.js";
import type { RateLimiter, Reading } from "../public/v1/rate-limit.js";
import { createRequestLog, logRequests, type RequestLog } from "../public/v1/request-log.js";
import { assertPublicApi } from "../public/v1/route-rules.js";
import { csrf } from "../security/csrf.js";
import { requireIdempotencyKey } from "./idempotency-key.js";

export interface AppEnv {
  Variables: {
    requestId: string;
    /** The installation's own address, for the links an answer gives; a worker's port has none. */
    publicOrigin: string | undefined;
    clientAddress: string;
    session: AuthSession;
    /** Set on a `bearer` route once its key is known to be live; the request log files the call under it. */
    apiKey: ResolvedKey | undefined;
    /** Set as soon as a session, a key or a grant is found to be live: the address does not pay for the call. */
    identified: boolean | undefined;
    limits: readonly Reading[];
    /** Set when the address bucket refused the request: a flood from one address is kept out of the request log. */
    addressRefused: boolean | undefined;
    /** Set once a request has been let into a workspace the caller belongs to; the request log files it there. */
    workspaceId: string | undefined;
    /** Set by the MCP endpoint to the registry name of the tool a `tools/call` ran; the request log files it. */
    tool: string | undefined;
  };
}
export type App = OpenAPIHono<AppEnv>;

// A `portal` route is for a reviewer with no seat: it answers without any member session and never reads one, and the
// device cookie is looked up only when the handler asks for it. Like a session route it is cookie-only and `no-store`.
// A `bearer` route is for an API key: it reads the `Authorization` header and no cookie, and reaches one workspace.
const POLICIES = ["public", "session", "step_up", "portal", "bearer", "either"] as const;
type Policy = (typeof POLICIES)[number];

export interface RouteAuth {
  readonly resolveSession: SessionResolver;
  /** The bytes a key's secret is stored and compared as. */
  readonly keyDigest: (secret: string) => Buffer;
  /** The same under each previous pepper, for a key made before a pepper change. */
  readonly olderKeyDigests?: (secret: string) => readonly Buffer[];
  /** Refuses with `step_up_required` unless the session proved its identity again in the last ten minutes. */
  readonly requireStepUp: (session: AuthSession) => Promise<void>;
  /** Takes one token of the address's portal read allowance, and refuses with 429 when it is spent. */
  readonly spendPortalRead: (address: string) => Promise<void>;
  /** The address, session, key and person buckets. */
  readonly limiter: RateLimiter;
  /** Whether this server sends mail: only then is a key or token of an unconfirmed person refused. */
  readonly mailConfigured: boolean;
}

// A workspace access without a permission lets any member in. The handler never sees a workspace id that did not come
// through this declaration. A `credential` route is for a key or token alone and names no workspace: it is told whose
// the credential is and where it reaches.
export type Access =
  | "none"
  | "user"
  | "credential"
  | { readonly workspace: string; readonly permission?: Permission; readonly split?: true }
  | { readonly organization: string };

type OrganizationAccess = Extract<Access, { readonly organization: string }>;

/** The access of every route that writes posts, queues, labels or recurrence rules. */
export const EDIT = { workspace: "workspace_id", permission: "posts.edit" } as const;

// Each call is its own short scoped transaction, so the handler may call outside the database between them (no
// external call inside a transaction).
// On an idempotent route, the call marked `answer` is the last write: its result is the answer of the request, and the
// request's key is finished in that call's transaction. A write call that only asks whether the caller may write is
// marked `writesNothing`, so a later refusal gives the key back.
export type Scoped = <T>(
  write: boolean,
  run: (tx: TenantTx, scope: AuthorizedScope) => Promise<T>,
  options?: { readonly answer?: true; readonly writesNothing?: true },
) => Promise<T>;

export interface RegisteredRoute {
  readonly method: string;
  readonly path: string;
  readonly policy: Policy;
  readonly access: Access;
  /** The scope a key needs, on a route that takes one and asks a permission. */
  readonly scope?: Scope;
  readonly looseQuery: boolean;
  /**
   * `web`: the web-client CSRF check runs; `token`: the path token is the credential (the one-click unsubscribe);
   * `none`: a program calls the route and no cookie is read (the OAuth token endpoint).
   */
  readonly csrf: "web" | "token" | "none";
  /** Part of the public API: documented, with an output allowlist. */
  readonly publicApi: boolean;
  /** The path as the document writes it, with `{name}` parameters. */
  readonly documentPath: string;
  /** The route reads these headers, which the document lists as parameters. */
  readonly headers: readonly ("Idempotency-Key" | "If-Match")[];
  readonly optionalIfMatch?: true;
  readonly deprecation?: Deprecation;
}

/** What the generated OpenAPI document says about a public route. */
interface RouteMeta {
  readonly summary: string;
  readonly description?: string;
  readonly tags?: readonly string[];
}

const MAX_BODY_BYTES = 1024 * 1024;
type Shape = z.ZodType<Record<string, unknown>>;
const noInput = z.strictObject({});

// `run` calls only definers and makes no outbound call.
export type InUserTx = <T>(run: (tx: TenantTx) => Promise<T>) => Promise<T>;

/** The live credential of a `credential` route and the workspaces it reaches, each with the key that acts there. */
export interface Reached {
  readonly door: Door;
  readonly workspaces: readonly GrantedWorkspace[];
}

interface Input<B, Q, P, A extends Access> {
  readonly body: B extends Shape ? z.infer<B> : undefined;
  readonly query: z.infer<Q & Shape>;
  readonly params: P extends Shape ? z.infer<P> : undefined;
  readonly clientAddress: string;
  readonly c: Context<AppEnv>;
  /** On a `page` route, where the request's cursor says the page starts; absent on the first page. */
  readonly position: { readonly createdAt?: string; readonly id: string } | undefined;
  /** The live grant behind the request's device cookie; for `portal` routes. */
  readonly portal: () => Promise<PortalSession | undefined>;
  readonly reached: A extends "credential" ? Reached : undefined;
  readonly tx: A extends "none" | "user" | "credential" | { split: true } ? undefined : TenantTx;
  readonly scope: A extends { split: true }
    ? undefined
    : A extends { workspace: string }
      ? AuthorizedScope
      : A extends { organization: string }
        ? OrganizationScope
        : undefined;
  readonly scoped: A extends { split: true } ? Scoped : undefined;
  readonly inUserTx: A extends "user" ? InUserTx : undefined;
}

export interface RouteSpec<
  B extends Shape | undefined,
  Q extends Shape,
  P extends Shape | undefined,
  A extends Access,
> {
  readonly method: "get" | "post" | "put" | "patch" | "delete";
  readonly path: string;
  readonly policy: Policy;
  readonly access: A;
  readonly body?: B;
  /** The body may be left out (a DELETE that can name targets); a request that has none reads as `{}`, so every field of `body` is optional. */
  readonly optionalBody?: boolean;
  // The request must declare its `content-length` and no `transfer-encoding`, so the limit rests on the declared
  // length and nothing is buffered here; the handler bounds the stream it reads at that length, since a body can lie.
  readonly rawBody?: { readonly maxBytes: number };
  readonly query?: Q;
  // For the SPA shell route and the OAuth callback (a provider may add parameters, RFC 6749 section 4.1.2).
  readonly looseQuery?: boolean;
  readonly params?: P;
  /** The scope a key needs to call a `bearer` route; its permission code only narrows by the creator's live role. */
  readonly scope?: Scope;
  /** The route authenticates by its cookie alone: a request carrying an `Authorization` header is refused. */
  readonly cookieOnly?: boolean;
  /**
   * The one opt-out of the web-client CSRF check, only for a `public` route whose path token is the credential:
   * a mail client's one-click POST carries neither the origin nor the client header, and no ambient credential.
   */
  readonly csrf?: "token" | "none";
  /**
   * A form-encoded body the handler reads itself from `c`, bounded by `maxBytes` (the OAuth token endpoint, which a
   * program calls with a form, RFC 6749 section 3.2). Only a public POST with no cookie, so `csrf` is `none`.
   */
  readonly formBody?: { readonly maxBytes: number };
  /**
   * A JSON body the handler reads and checks itself from `c`, bounded by `maxBytes`, because its errors have a shape of
   * their own (dynamic client registration, RFC 7591). Only a public POST with no cookie, so `csrf` is `none`.
   */
  readonly jsonBody?: {
    readonly maxBytes: number;
    /** Runs before the refusal of a body over the bound, which the handler never sees. */
    readonly onOversize?: (c: Context<AppEnv>) => Promise<void>;
  };
  /**
   * The route is part of the public API: it appears in the generated document and its answer is `output` parsed, so a key
   * the schema does not name is dropped. Every other route is hidden from the document and keeps its `{data}` answer.
   */
  readonly publicApi?: true;
  readonly output?: z.ZodType;
  /** `output` for a signed-in caller, where it carries more; a key is always answered with `output`, the documented one. */
  readonly sessionOutput?: z.ZodType;
  /**
   * A list: `output` is the schema of one item, the query carries `cursor` and `limit`, and the handler answers a
   * `PageResult`, which is wrapped in the one page envelope with a signed cursor. `pageMeta` names what a page says
   * besides its rows.
   */
  readonly page?: true;
  readonly pageMeta?: z.ZodObject;
  /**
   * The request's `Idempotency-Key` is required and kept. `store`: a repeat of a committed request is answered with the
   * stored answer. `no_answer`: the answer carries a one-time secret, so none is stored and a repeat is refused.
   */
  readonly idempotent?: "store" | "no_answer";
  /** A public POST or DELETE that changes nothing (a validation call) says so; any other one must be `idempotent`. */
  readonly effect?: false;
  /**
   * The route requires `If-Match`, which the document lists as a header parameter; `optional` is a route that compares
   * it only when it is sent.
   */
  readonly ifMatch?: true | "optional";
  /** The success answers besides `status`, which the document describes: `204` has no body, `200` has the output. */
  readonly responses?: Readonly<Partial<Record<200 | 204, string>>>;
  /** A call with a bucket of its own, spent after the principal's: it is the one thing that spends it. */
  readonly bucket?: "api_validate";
  readonly meta?: RouteMeta;
  /** The route is on its way out: it says so on every answer, and answers 410 from its sunset on. */
  readonly deprecation?: Deprecation;
  readonly status?: 200 | 201 | 202;
  readonly handler: (input: Input<B, Q, P, A>) => unknown;
}

interface RouteState {
  readonly publicOrigin: string;
  readonly originPolicy: OriginPolicy;
  readonly auth: RouteAuth;
  readonly pool: AppPool;
  readonly logger: Logger;
  readonly routes: RegisteredRoute[];
  readonly requestLog: RequestLog;
  readonly resolveKey: BearerResolver;
  /** The resolver of the `credential` routes, for tokens of the API audience. */
  readonly door: DoorResolver;
  readonly cursors: CursorCodec | undefined;
  readonly now: () => number;
}
const keyDigestsOf =
  (auth: RouteAuth): KeyDigests =>
  (secret) => [auth.keyDigest(secret), ...(auth.olderKeyDigests?.(secret) ?? [])];

const states = new WeakMap<App, RouteState>();

// A request the MCP endpoint makes of a route of this server on behalf of a credential it already resolved. The mark is
// in the async context of the call that makes it, so no header or address a client sends can state it.
interface InternalCall {
  readonly key: ResolvedKey;
  readonly origin: "mcp";
}
const internalCalls = new AsyncLocalStorage<InternalCall>();
const internalOf = (): InternalCall | undefined => internalCalls.getStore();

/** The origin an MCP call stamps on what it creates; a call from outside this server has none. */
export const callOrigin = (): "mcp" | undefined => internalOf()?.origin;

// The address bucket, the request log and the CSRF check belong to the request the client made, not to the one the
// MCP endpoint makes of a route on its behalf.
const unlessInternal =
  (guard: MiddlewareHandler): MiddlewareHandler =>
  (c, next) => {
    if (internalOf() === undefined) return guard(c, next);
    c.set("limits", []);
    return next();
  };

export function initRoutes(
  app: App,
  publicOrigin: string,
  auth: RouteAuth,
  pool: AppPool,
  logger: Logger,
  originPolicy: OriginPolicy,
  cursors?: CursorCodec,
  now: () => number = Date.now,
): void {
  states.set(app, {
    now,
    publicOrigin,
    originPolicy,
    auth,
    pool,
    logger,
    routes: [],
    requestLog: createRequestLog(pool, logger),
    resolveKey: createBearerResolver(pool, keyDigestsOf(auth), publicOrigin, auth.mailConfigured),
    door: createDoorResolver(pool, keyDigestsOf(auth), publicOrigin, "api", auth.mailConfigured),
    cursors,
  });
}

/** Resolves when the request log's writes for this app have ended; shutdown calls it before it ends the pool. */
export function requestLogSettled(app: App): Promise<void> {
  const state = states.get(app);
  if (!state) throw new Error("createApp must run before requestLogSettled");
  return state.requestLog.settled();
}

/** A route that is not a bearer route never reads `Authorization`, so any value in it is a refused credential, not an exemption. */
const refuseAuthorization: MiddlewareHandler = async (c, next) => {
  if (c.req.header("authorization") !== undefined) {
    throw new Refusal("unauthenticated", "this route does not authenticate by Authorization");
  }
  await next();
};

// The portal session of a request, looked up once. A cookie that resolves to no session costs the caller one token of
// the address's read allowance, so random cookies cannot make unbounded lookups; a live session spends nothing.
function portalOf(state: RouteState, c: Context<AppEnv>): () => Promise<PortalSession | undefined> {
  let found: Promise<PortalSession | undefined> | undefined;
  const look = async () => {
    const session = await resolvePortal(state.pool, c.req.raw.headers);
    if (session === undefined) await state.auth.spendPortalRead(c.get("clientAddress"));
    return session;
  };
  return () => {
    found ??= look();
    return found;
  };
}

// It runs after the input is validated, so a malformed request with a cookie is a 400 whoever it names.
async function authenticate(auth: RouteAuth, c: Context<AppEnv>, policy: Policy): Promise<readonly string[]> {
  const found = await auth.resolveSession(c.req.raw.headers);
  if (!found) throw new Refusal("unauthenticated", "no valid session");
  c.set("session", found.session);
  c.set("identified", true);
  await spendSession(c, auth.limiter, found.session.userId);
  if (policy === "step_up") await auth.requireStepUp(found.session);
  return found.cookies;
}

// An `Authorization` header means the key alone: no cookie is read for the call, so a bad key is a 401 whatever
// cookie rides along. A call the MCP endpoint makes carries the key it already resolved.
async function keyOf(state: RouteState, c: Context<AppEnv>, spec: AnySpec): Promise<ResolvedKey | undefined> {
  const { policy, access } = spec;
  const internal = internalOf();
  if (internal !== undefined) return internal.key;
  if (policy !== "bearer" && !(policy === "either" && c.req.header("authorization") !== undefined))
    return undefined;
  const workspaceParam = typeof access === "object" && "workspace" in access ? access.workspace : undefined;
  return state.resolveKey(c.req.raw.headers, {
    path: c.req.path,
    workspaceId: workspaceParam === undefined ? undefined : c.req.param(workspaceParam),
  });
}

// A call that names no workspace takes the buckets of the first key the credential acts with; a grant that reaches no
// workspace has none, so its person's bucket is taken.
async function spendReach(
  c: Context<AppEnv>,
  limiter: RateLimiter,
  door: Door,
  key: ResolvedKey | undefined,
): Promise<void> {
  if (key !== undefined) await spendKey(c, limiter, key);
  else if (door.kind === "oauth_client") await spendUser(c, limiter, door.userId);
}

async function reachOf(state: RouteState, c: Context<AppEnv>): Promise<Reached> {
  const door = await state.door(c.req.raw.headers);
  c.set("identified", true);
  const workspaces = await state.door.workspacesOf(door);
  const key = door.kind === "api_key" ? door.key : workspaces[0]?.key;
  c.set("apiKey", key);
  await spendReach(c, state.auth.limiter, door, key);
  return { door, workspaces };
}

// A bearer route reads the key from `Authorization` alone, then takes the key's bucket and its creator's.
async function principalOf(
  state: RouteState,
  c: Context<AppEnv>,
  spec: AnySpec,
): Promise<{ readonly who: Who; readonly cookies: readonly string[] }> {
  const { policy } = spec;
  const bucket = spec.bucket !== undefined;
  if (spec.access === "credential") return { who: { reached: await reachOf(state, c) }, cookies: [] };
  const key = await keyOf(state, c, spec);
  if (key !== undefined) {
    c.set("apiKey", key);
    c.set("identified", true);
    // The MCP call took the key's bucket once for the tool call, so the routes it runs do not take it again.
    if (internalOf() === undefined) await spendKey(c, state.auth.limiter, key);
    if (bucket) await spendValidate(c, state.auth.limiter, key.keyId);
    return { who: { key }, cookies: [] };
  }
  const cookies = isMemberless(policy) ? [] : await authenticate(state.auth, c, policy);
  if (bucket && !isMemberless(policy)) await spendValidate(c, state.auth.limiter, c.get("session").userId);
  return { who: { session: c.get("session") }, cookies };
}

export function registeredRoutes(app: App): readonly RegisteredRoute[] {
  return states.get(app)?.routes ?? [];
}

const JSON_TYPE = /^application\/json\s*(;|$)/i;

const requireJson: MiddlewareHandler = async (c, next) => {
  if (!JSON_TYPE.test(c.req.header("content-type") ?? "")) {
    throw new Refusal("unsupported_media_type", "the body is not application/json");
  }
  await next();
};

const FORM_TYPE = /^application\/x-www-form-urlencoded\s*(;|$)/i;

const requireForm: MiddlewareHandler = async (c, next) => {
  if (!FORM_TYPE.test(c.req.header("content-type") ?? "")) {
    throw new Refusal("unsupported_media_type", "the body is not application/x-www-form-urlencoded");
  }
  await next();
};

// A client that names a JSON type but sends no body sends nothing: the type is dropped, so the optional body reads as
// absent. A body that is sent still has to be JSON, which the validator checks.
const dropTypeOfEmptyBody: MiddlewareHandler = async (c, next) => {
  const length = c.req.header("content-length");
  const empty = (length === undefined || length === "0") && c.req.header("transfer-encoding") === undefined;
  if (empty) c.req.raw.headers.delete("content-type");
  await next();
};

function tooLarge(): never {
  throw new Refusal("payload_too_large", "the body is over the limit");
}

/**
 * A raw-body route that answers without having read its body (a refusal, in the middleware or the handler) cancels it,
 * so a client trickling a declared 64 MiB cannot hold the connection open on a request that was already refused.
 */
const cancelUnreadBody =
  (logger: Logger): MiddlewareHandler<AppEnv> =>
  async (c, next) => {
    try {
      await next();
    } finally {
      const body = c.req.raw.body;
      // A failing cancel changes nothing for the client (the request was already answered); the operator sees why.
      if (body && !body.locked && !c.req.raw.bodyUsed)
        body.cancel().catch((error: unknown) => {
          logger.warn({ requestId: c.get("requestId"), err: error }, "request body did not cancel");
        });
    }
  };

const DIGITS = /^\d{1,10}$/;

/**
 * A raw body states its length: digits (Hono's limit reads `12abc` as 12), above zero, and no transfer-encoding, with
 * which the limit would buffer the whole body in memory. Runs before the limit, which then trusts the header.
 */
const requireLength: MiddlewareHandler = async (c, next) => {
  const length = c.req.header("content-length");
  if (c.req.header("transfer-encoding") !== undefined || length === undefined || !DIGITS.test(length)) {
    throw new Refusal("validation_failed", "the body must declare its content-length");
  }
  if (Number(length) === 0) throw new Refusal("validation_failed", "the body is empty");
  await next();
};

type ValidTarget = "json" | "query" | "param";
// Hono types `valid` per route; this wrapper is the one place that reads the validated data untyped.
const validated = (c: Context<AppEnv>, target: ValidTarget): unknown =>
  (c.req as unknown as { valid(target: ValidTarget): unknown }).valid(target);

function assertStrict(where: string, schema: Shape | undefined): void {
  if (!schema) return;
  const def = schema._zod.def as z.core.$ZodObjectDef;
  if (def.type !== "object" || def.catchall?._zod.def.type !== "never") {
    throw new Error(`defineRoute: the ${where} schema must be a strict object (z.strictObject)`);
  }
}

function assertKeyed(spec: AnySpec): void {
  const keyed = spec.policy === "bearer" || spec.policy === "either";
  if (keyed && !spec.publicApi) {
    throw new Error(
      `defineRoute: ${spec.method} ${spec.path}: a bearer or either route needs publicApi, which spends its buckets`,
    );
  }
  if ((keyed && spec.access !== "credential") !== (spec.scope !== undefined)) {
    throw new Error(
      `defineRoute: ${spec.method} ${spec.path}: only a publicApi bearer or either route names the scope a key needs, and it must`,
    );
  }
}

function assertFormBody(spec: RouteSpec<Shape | undefined, Shape, Shape | undefined, Access>): void {
  const { access, policy, method } = spec;
  const form = spec.formBody !== undefined || spec.jsonBody !== undefined;
  if (form !== (spec.csrf === "none")) {
    throw new Error(`defineRoute: ${method} ${spec.path}: a form body and the csrf opt-out come together`);
  }
  if (spec.formBody && spec.jsonBody) {
    throw new Error(
      `defineRoute: ${method} ${spec.path}: a route reads a form body or a JSON body, not both`,
    );
  }
  if (form && (method !== "post" || policy !== "public" || access !== "none" || spec.body || spec.rawBody)) {
    throw new Error(
      `defineRoute: ${method} ${spec.path}: a form body is for a public POST with no other body`,
    );
  }
}

function assertAccess(spec: RouteSpec<Shape | undefined, Shape, Shape | undefined, Access>): void {
  const { access, policy, method, params } = spec;
  const bodyOwner =
    access === "user" ||
    (typeof access === "object" && "permission" in access && access.permission !== undefined);
  if (spec.rawBody && (method !== "put" || spec.body || !bodyOwner)) {
    throw new Error(
      `defineRoute: ${method} ${spec.path}: a raw body is for a PUT by a user or with a workspace permission, and no JSON body`,
    );
  }
  if (spec.csrf === "token" && (policy !== "public" || method !== "post" || !params)) {
    throw new Error(
      `defineRoute: ${method} ${spec.path}: the token CSRF opt-out is for a public POST with a token`,
    );
  }
  assertFormBody(spec);
  assertKeyed(spec);
  if (
    spec.idempotent &&
    (method === "get" || isMemberless(policy) || typeof access !== "object" || !("workspace" in access))
  ) {
    throw new Error(
      `defineRoute: ${method} ${spec.path}: an idempotent route is a POST, PUT, PATCH or DELETE of a member in a workspace`,
    );
  }
  const problem = accessProblem(access, policy, method, params);
  if (problem) throw new Error(`defineRoute: ${method} ${spec.path}: ${problem}`);
}

const isMemberless = (policy: Policy): boolean => policy === "public" || policy === "portal";
// The policies that authenticate by cookie or by no credential, so an `Authorization` header is never theirs.
const COOKIE_POLICIES: ReadonlySet<Policy> = new Set(["session", "step_up", "portal"]);

function workspacelessProblem(
  access: "none" | "credential",
  policy: Policy,
  method: string,
): string | undefined {
  if (access === "none")
    return isMemberless(policy) ? undefined : "access none is only for a public or portal route";
  if (policy === "bearer" && method === "get") return undefined;
  return "access credential is only for a bearer read";
}

function accessProblem(
  access: Access,
  policy: Policy,
  method: string,
  params: Shape | undefined,
): string | undefined {
  if (access === "none" || access === "credential") return workspacelessProblem(access, policy, method);
  if (isMemberless(policy)) return `a ${policy} route has no member principal, so its access is none`;
  if (
    (policy === "bearer" || policy === "either") &&
    (typeof access !== "object" || !("workspace" in access))
  ) {
    return "a bearer or either route reaches one workspace, so its access names a workspace";
  }
  if (access === "user") return undefined;
  const shape = (params?._zod.def as z.core.$ZodObjectDef | undefined)?.shape ?? {};
  if (typeof access === "object" && access !== null && "organization" in access) {
    return organizationProblem(access, method, shape);
  }
  if (typeof access !== "object" || access === null || typeof access.workspace !== "string") {
    return "access is none, user, a workspace access or an organization access";
  }
  return workspaceProblem(access, method, shape);
}

function organizationProblem(
  access: OrganizationAccess,
  method: string,
  shape: Record<string, unknown>,
): string | undefined {
  if (method !== "get") return "an organization access is read-only";
  return Object.hasOwn(shape, access.organization)
    ? undefined
    : `the organization parameter ${access.organization} is not in params`;
}

function workspaceProblem(
  access: Extract<Access, { readonly workspace: string }>,
  method: string,
  shape: Record<string, unknown>,
): string | undefined {
  if (!Object.hasOwn(shape, access.workspace))
    return `the workspace parameter ${access.workspace} is not in params`;
  if (access.permission === undefined) {
    if (access.split) return "a split access picks read or write per call, so it needs a permission";
    return method === "get" ? undefined : "a workspace access that changes data needs a permission";
  }
  return PERMISSIONS.includes(access.permission) ? undefined : "unknown permission";
}

const DENIALS: Readonly<Record<ScopeDenial, ErrorCode>> = {
  not_found: "not_found",
  forbidden: "forbidden",
  invalid: "validation_failed",
  limit_reached: "limit_reached",
  archived: "conflict",
  deletion_pending: "conflict",
};

const userTx =
  (pool: AppPool, userId: string): InUserTx =>
  async (run) => {
    try {
      return await withUser(pool, userId, run);
    } catch (error) {
      throw definerRefusal(error) ?? error;
    }
  };

type Base = Omit<Input<unknown, Shape, unknown, Access>, "reached" | "tx" | "scope" | "scoped" | "inUserTx">;

function scopeRequest(
  access: { readonly workspace: string; readonly permission?: Permission },
  params: Record<string, unknown> | undefined,
  method: string,
): ScopeRequest {
  const target = String(params?.[access.workspace]);
  const write = method !== "get";
  return access.permission === undefined
    ? { target, write }
    : { target, permission: access.permission, write };
}

// Any refusal is the one `not_found`, so an absent organization and one the caller cannot reach look the same.
async function runOrganization(
  state: RouteState,
  spec: RouteSpec<Shape | undefined, Shape, Shape | undefined, Access>,
  base: Base,
  session: AuthSession,
  access: OrganizationAccess,
): Promise<unknown> {
  const target = String((base.params as Record<string, unknown> | undefined)?.[access.organization]);
  const outcome = await withOrganization(state.pool, session.userId, target, (tx, scope) =>
    Promise.resolve(spec.handler({ ...base, tx, scope, inUserTx: undefined } as never)),
  );
  if (!outcome.ok) throw new Refusal(DENIALS[outcome.denial], `scope denied: ${outcome.denial}`);
  return outcome.value;
}

/** Who a request acts as: a person with a session, an API key, or a credential that names no workspace. */
type Who = { readonly session: AuthSession } | { readonly key: ResolvedKey } | { readonly reached: Reached };

function sessionOf(who: Who): AuthSession {
  if (!("session" in who)) throw new Error("defineRoute: a key reached a route that needs a session");
  return who.session;
}

// The key's scopes are a property of the key, so a route they do not cover is refused before the database is asked
// anything, whatever workspace the call names.
function requireScope(key: ResolvedKey, needs: Scope | undefined): void {
  if (needs === undefined || !expandScopes(key.scopes).has(needs)) {
    throw new Refusal("forbidden", "the key's scopes do not cover this route", {
      details: { reason: "scope_missing" },
    });
  }
}

function enterWorkspace<T>(
  state: RouteState,
  who: Who,
  request: ScopeRequest,
  needs: Scope | undefined,
  run: (tx: TenantTx, scope: AuthorizedScope) => Promise<T>,
): Promise<ScopeResult<T>> {
  if (!("key" in who)) return withScope(state.pool, sessionOf(who).userId, request, run);
  requireScope(who.key, needs);
  return withKeyScope(state.pool, who.key, request, run);
}

async function runScoped(
  state: RouteState,
  spec: RouteSpec<Shape | undefined, Shape, Shape | undefined, Access>,
  base: Base,
  who: Who,
): Promise<unknown> {
  const { access } = spec;
  if (access === "none" || access === "user") {
    const inUserTx = access === "user" ? userTx(state.pool, sessionOf(who).userId) : undefined;
    return spec.handler({ ...base, tx: undefined, scope: undefined, inUserTx } as never);
  }
  if (access === "credential") {
    const { reached } = who as { readonly reached: Reached };
    return spec.handler({
      ...base,
      reached,
      tx: undefined,
      scope: undefined,
      inUserTx: undefined,
    } as never);
  }
  if ("organization" in access) return runOrganization(state, spec, base, sessionOf(who), access);
  const entered = enterWorkspaceOf(state, spec, base, who, access);
  if (spec.idempotent) return runKeyed(state, spec, base, entered, access);
  if (access.split) {
    const scoped: Scoped = (write, run) => entered(write ? "post" : "get", run);
    return spec.handler({ ...base, tx: undefined, scope: undefined, scoped, inUserTx: undefined } as never);
  }
  return entered(spec.method, (tx, scope) =>
    Promise.resolve(spec.handler({ ...base, tx, scope, inUserTx: undefined } as never)),
  );
}

// The workspace the request names, entered as a transaction of its own per call.
function enterWorkspaceOf(
  state: RouteState,
  spec: AnySpec,
  base: Base,
  who: Who,
  access: Extract<Access, { readonly workspace: string }>,
): Enter {
  const params = base.params as Record<string, unknown> | undefined;
  return async <T>(method: string, run: (tx: TenantTx, scope: AuthorizedScope) => Promise<T>): Promise<T> => {
    // Let in (or refused for a reason only a member is told), the caller belongs to the workspace; a missing one and
    // one the caller is outside of are the same not_found and stay out of its log.
    const inside = (): void => base.c.set("workspaceId", String(params?.[access.workspace]));
    const outcome = await enterWorkspace(
      state,
      who,
      scopeRequest(access, params, method),
      spec.scope,
      (tx, scope) => {
        inside();
        return run(tx, scope);
      },
    );
    if (!outcome.ok && outcome.denial !== "not_found" && outcome.denial !== "invalid") inside();
    if (!outcome.ok)
      throw new Refusal(DENIALS[outcome.denial], `scope denied: ${outcome.denial}`, {
        ...(outcome.denial === "archived" ? { details: { reason: "workspace_archived" } } : {}),
        ...(outcome.denial === "deletion_pending"
          ? { details: { reason: "workspace_deletion_pending" } }
          : {}),
      });
    return outcome.value;
  };
}

const jsonOf = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null));

// The request is taken under its key before its transaction, and its answer is stored in that transaction. A split route
// reads the database first, so a workspace in its grace period can still be used by a route that says so.
function runKeyed(
  state: RouteState,
  spec: AnySpec,
  base: Base,
  entered: Enter,
  access: Extract<Access, { readonly workspace: string }>,
): Promise<Response> {
  const params = (base.params ?? {}) as Record<string, string>;
  const split = access.split === true;
  const answer = (result: unknown) => answerOf(state, base.c, spec, result);
  return runIdempotent({
    mode: spec.idempotent as Mode,
    key: requireIdempotencyKey(base.c),
    workspaceId: String(params[access.workspace]),
    hash: requestHash({
      method: spec.method,
      template: spec.path,
      params,
      query: jsonOf(base.query) as Record<string, string>,
      body: jsonOf(base.body),
    }),
    method: split ? "get" : spec.method,
    enter: entered,
    logger: state.logger,
    route: split
      ? {
          split: true,
          run: ({ finish, committed }) => {
            const scoped: Scoped = async (write, run, options) => {
              const value = await entered(write ? "post" : "get", async (tx, scope) => {
                const made = await run(tx, scope);
                if (options?.answer) await finish(tx, answer(made));
                return made;
              });
              if (write && !options?.writesNothing) committed();
              return value;
            };
            return Promise.resolve(
              spec.handler({
                ...base,
                tx: undefined,
                scope: undefined,
                scoped,
                inUserTx: undefined,
              } as never),
            );
          },
        }
      : {
          split: false,
          run: async (tx, scope) =>
            answer(await spec.handler({ ...base, tx, scope, inUserTx: undefined } as never)),
        },
  });
}

/**
 * The headers the policy adds to an answer. An answer for a signed-in caller is that caller's, so a shared cache must
 * never replay it to another: it is `no-store` unless the handler chose a value. The cookies a sliding refresh produced
 * ride along, but a cookie the handler already set (a sign-out's expiry) is not overridden by them.
 */
function withPolicyHeaders(response: Response, policy: Policy, cookies: readonly string[]): Response {
  if (policy !== "public" && !response.headers.has("cache-control")) {
    response.headers.set("cache-control", "no-store");
  }
  const set = new Set(response.headers.getSetCookie().map((line) => line.split("=")[0]));
  for (const cookie of cookies) {
    if (!set.has(cookie.split("=")[0])) response.headers.append("set-cookie", cookie);
  }
  return response;
}

const jsonBodyGuards = (optional: boolean): MiddlewareHandler[] => [
  bodyLimit({ maxSize: MAX_BODY_BYTES, onError: tooLarge }),
  optional ? dropTypeOfEmptyBody : requireJson,
];

const jsonBodyOf = (schema: Shape, optional: boolean) => ({
  required: !optional,
  content: { "application/json": { schema: schema as never } },
});

type AnySpec = RouteSpec<Shape | undefined, Shape, Shape | undefined, Access>;

function pageEnvelope(spec: AnySpec): z.ZodType {
  const meta = z.object({ next_cursor: z.string().nullable() });
  return z.object({
    data: z.array(spec.output as z.ZodType),
    meta: spec.pageMeta ? meta.extend(spec.pageMeta.shape) : meta,
  });
}

function headersOf(spec: AnySpec): RegisteredRoute["headers"] {
  return [
    ...(spec.idempotent ? (["Idempotency-Key"] as const) : []),
    ...(spec.ifMatch ? (["If-Match"] as const) : []),
  ];
}

function extraAnswers(spec: AnySpec, json: (schema: z.ZodType) => object): Record<number, object> {
  const answers: Record<number, object> = {};
  for (const [status, description] of Object.entries(spec.responses ?? {})) {
    answers[Number(status)] =
      status === "204" ? { description } : { description, ...json(dataEnvelope(spec.output as z.ZodType)) };
  }
  return answers;
}

// Only a publicApi route is listed in the generated document; every other route is hidden from it and still served.
function documentOf(spec: AnySpec) {
  const ok = spec.status ?? 200;
  if (!spec.publicApi || !spec.output) return { hide: true, responses: { [ok]: { description: "OK" } } };
  const json = (schema: z.ZodType) => ({ content: { "application/json": { schema: schema as never } } });
  return {
    hide: false,
    ...(spec.deprecation ? { deprecated: true } : {}),
    ...(spec.meta ? { summary: spec.meta.summary, description: spec.meta.description } : {}),
    ...(spec.meta?.tags ? { tags: [...spec.meta.tags] } : {}),
    responses: {
      ...extraAnswers(spec, json),
      [ok]: { description: "OK", ...json(spec.page ? pageEnvelope(spec) : dataEnvelope(spec.output)) },
      default: { description: "The error answer", ...json(errorEnvelope) },
    },
  };
}

// The ids as the params schema reads them: one id written in two ways is one list.
const idsOf = (c: Context<AppEnv>) => validated(c, "param") as Readonly<Record<string, string>>;

// One list is a route with the ids of its path, such as the log of one endpoint.
const listOf = (spec: AnySpec, c: Context<AppEnv>): string =>
  spec.path.replace(/\{(\w+)\}/g, (_, name: string) => String(idsOf(c)[name]));

// The cursor of a list is signed for its workspace and the list, so one from another is one refusal.
function positionOf(state: RouteState, spec: AnySpec, query: unknown, c: Context<AppEnv>) {
  const cursor = (query as { cursor?: string }).cursor;
  if (cursor === undefined) return undefined;
  const access = spec.access as { readonly workspace: string };
  const workspaceId = String(idsOf(c)[access.workspace]);
  if (!state.cursors) throw new Error(`defineRoute: ${spec.path} reads a cursor without a codec`);
  return state.cursors.open(cursor, { workspaceId, route: listOf(spec, c) });
}

function pageAnswerOf(state: RouteState, c: Context<AppEnv>, spec: AnySpec, page: PageResult): Response {
  if (!spec.output || !state.cursors)
    throw new Error(`defineRoute: ${spec.path} answered a page without a codec`);
  const binding = { workspaceId: c.get("workspaceId") as string, route: listOf(spec, c) };
  const { cursors } = state;
  const body = pageBody(
    spec.output,
    page.rows,
    page.limit,
    page.positionOf,
    (position) => cursors.seal(binding, position),
    spec.pageMeta ? (spec.pageMeta.parse(page.meta) as Record<string, unknown>) : {},
  );
  return c.json(body, 200);
}

const shownTo = (c: Context<AppEnv>, spec: AnySpec): AnySpec =>
  spec.sessionOutput && c.get("session") !== undefined ? { ...spec, output: spec.sessionOutput } : spec;

function answerOf(state: RouteState, c: Context<AppEnv>, route: AnySpec, result: unknown): Response {
  const spec = shownTo(c, route);
  if (result instanceof PageResult) return pageAnswerOf(state, c, spec, result);
  if (result instanceof Answered) {
    if (result.status === 204) return c.body(null, 204);
    return answerOf(state, c, { ...spec, status: result.status }, result.data);
  }
  const status = spec.status ?? 200;
  if (spec.publicApi && spec.output)
    return publicAnswer(c, `${spec.method} ${spec.path}`, spec.output, status, result);
  return result instanceof Response ? result : c.json({ data: result ?? null }, status);
}

// Set before anything can refuse, so an error answer of a bearer route is as uncacheable and as keyed on the credential
// as a good one.
const bearerHeaders: MiddlewareHandler = async (c, next) => {
  c.header("Cache-Control", "no-store");
  c.header("Vary", "Authorization");
  await next();
};

// A credential in the address would reach logs and referrers: it is refused, never read, whatever else the request holds.
const QUERY_CREDENTIALS = ["access_token", "bearer_token", "token"] as const;
const refuseQueryCredential =
  (origin: string): MiddlewareHandler =>
  async (c, next) => {
    if (QUERY_CREDENTIALS.some((name) => c.req.query(name) !== undefined)) {
      throw new Refusal("unauthenticated", "a credential in the query string is refused", {
        challenge: challengesOf(origin, c.req.path).invalid,
      });
    }
    await next();
  };

const csrfUnlessKey =
  (check: MiddlewareHandler): MiddlewareHandler =>
  (c, next) =>
    c.req.header("authorization") !== undefined ? next() : check(c, next);

function csrfOf(state: RouteState, spec: AnySpec): MiddlewareHandler {
  const check = csrf(state.originPolicy, spec.policy === "portal" ? "portal" : "app");
  return spec.policy === "either" ? csrfUnlessKey(check) : check;
}

// A call with neither a cookie nor an `Authorization` header has nothing to say who it is: it is told to sign in
// before anything else of it is judged.
const requireCredential: MiddlewareHandler = async (c, next) => {
  if (c.req.header("cookie") === undefined && c.req.header("authorization") === undefined) {
    throw new Refusal("unauthenticated", "no valid session");
  }
  await next();
};

// A bearer route refuses a call with no key itself, with the challenge that says how to get one.
const asksForSession = (policy: Policy): boolean => !isMemberless(policy) && policy !== "bearer";

const workspaceParamOf = (spec: AnySpec): string | undefined =>
  typeof spec.access === "object" && "workspace" in spec.access ? spec.access.workspace : undefined;

// A route with no member takes the address's token before anything, on the public API. Every other route takes it only
// for a call that proved nobody, whatever refused it, so it wraps everything that can refuse.
function edgeOf(state: RouteState, spec: AnySpec): MiddlewareHandler[] {
  if (isMemberless(spec.policy)) {
    return spec.publicApi ? [unlessInternal(publicEdge(state.auth.limiter) as MiddlewareHandler)] : [];
  }
  return [
    unlessInternal(unprovenEdge(state.auth.limiter) as MiddlewareHandler),
    ...(spec.publicApi ? [unlessInternal(refuseUrlCredential as MiddlewareHandler)] : []),
  ];
}

function middlewareOf(state: RouteState, spec: AnySpec): MiddlewareHandler[] {
  const middleware: MiddlewareHandler[] = [
    ...(spec.policy === "bearer" || spec.policy === "either"
      ? [bearerHeaders, refuseQueryCredential(state.publicOrigin)]
      : []),
    ...(spec.publicApi
      ? [
          unlessInternal(
            logRequests(state.requestLog, spec.path, workspaceParamOf(spec)) as MiddlewareHandler,
          ),
        ]
      : []),
    ...edgeOf(state, spec),
    // After the log, so a call refused as gone is recorded, in the instance log: no key has been read yet.
    ...(spec.deprecation ? [markDeprecated(spec.deprecation, state.now)] : []),
    ...(spec.cookieOnly || COOKIE_POLICIES.has(spec.policy) ? [refuseAuthorization] : []),
    ...(asksForSession(spec.policy) ? [unlessInternal(requireCredential)] : []),
    // A bearer route reads no cookie, so there is nothing for a forged request to ride on; an either route reads none
    // either when it carries a key.
    ...(spec.csrf !== undefined || spec.policy === "bearer" ? [] : [unlessInternal(csrfOf(state, spec))]),
  ];
  if (spec.body) middleware.push(...jsonBodyGuards(spec.optionalBody === true));
  if (spec.formBody) {
    middleware.push(
      cancelUnreadBody(state.logger),
      requireForm,
      bodyLimit({ maxSize: spec.formBody.maxBytes, onError: tooLarge }),
    );
  }
  if (spec.jsonBody) {
    const { maxBytes, onOversize } = spec.jsonBody;
    middleware.push(
      cancelUnreadBody(state.logger),
      requireJson,
      bodyLimit({
        maxSize: maxBytes,
        onError: async (c) => {
          await onOversize?.(c as Context<AppEnv>);
          return tooLarge();
        },
      }),
    );
  }
  if (spec.rawBody)
    middleware.push(
      cancelUnreadBody(state.logger),
      requireLength,
      bodyLimit({ maxSize: spec.rawBody.maxBytes, onError: tooLarge }),
    );
  return middleware;
}

export function defineRoute<
  B extends Shape | undefined = undefined,
  Q extends Shape = typeof noInput,
  P extends Shape | undefined = undefined,
  A extends Access = Access,
>(app: App, spec: RouteSpec<B, Q, P, A>): void {
  const state = states.get(app);
  if (!state) throw new Error("createApp must run before defineRoute");
  assertStrict("body", spec.body);
  if (!spec.looseQuery) assertStrict("query", spec.query);
  assertStrict("params", spec.params);
  assertAccess(spec as never);
  if (spec.publicApi) assertPublicApi(spec);
  const route = createRoute({
    method: spec.method,
    path: spec.path,
    middleware: middlewareOf(state, spec as never),
    request: {
      query: (spec.query ?? noInput) as never,
      ...(spec.params ? { params: spec.params as never } : {}),
      ...(spec.body ? { body: jsonBodyOf(spec.body, spec.optionalBody === true) } : {}),
    },
    ...documentOf(spec),
  });
  app.openapi(
    route as never,
    (async (c: Context<AppEnv>) => {
      const { who, cookies } = await principalOf(state, c, spec as never);
      const query = validated(c, "query");
      const params = spec.params ? validated(c, "param") : undefined;
      const base = {
        portal: portalOf(state, c),
        body: spec.body ? (validated(c, "json") ?? (spec.optionalBody ? {} : undefined)) : undefined,
        query,
        params,
        clientAddress: c.get("clientAddress"),
        c,
        position: spec.page ? positionOf(state, spec as never, query, c) : undefined,
      };
      const result = await runScoped(state, spec as never, base as Base, who);
      const answer = spec.idempotent ? (result as Response) : answerOf(state, c, spec as never, result);
      return withPolicyHeaders(answer, spec.policy, cookies);
    }) as never,
  );
  state.routes.push({
    method: spec.method.toUpperCase(),
    path: spec.path.replaceAll(/\/{(.+?)}/g, "/:$1"),
    policy: spec.policy,
    access: spec.access,
    ...(spec.scope === undefined ? {} : { scope: spec.scope }),
    looseQuery: spec.looseQuery === true,
    csrf: spec.csrf ?? "web",
    publicApi: spec.publicApi === true,
    documentPath: spec.path,
    headers: headersOf(spec as never),
    ...(spec.ifMatch === "optional" ? { optionalIfMatch: true } : {}),
    ...(spec.deprecation ? { deprecation: spec.deprecation } : {}),
  });
}

/** A request the endpoint makes of one of this server's routes. */
export interface RouteCall {
  readonly method: "GET" | "POST" | "PATCH" | "DELETE";
  readonly path: string;
  readonly query?: Readonly<Record<string, string>>;
  readonly body?: unknown;
  readonly idempotencyKey?: string;
  readonly ifMatch?: string;
}

export interface RouteAnswer {
  readonly status: number;
  readonly body: unknown;
  readonly headers: Headers;
}

/** What a bearer endpoint outside the route table (the MCP endpoint) gets of the server's shared parts. */
export interface Endpoint {
  readonly publicOrigin: string;
  readonly originPolicy: OriginPolicy;
  readonly pool: AppPool;
  readonly logger: Logger;
  /** The keyed digest a stored credential is kept as. */
  readonly digest: (secret: string) => Buffer;
  readonly door: DoorResolver;
  /** Takes the key's buckets, as a route that serves the key would; without `creator` the creator's is left alone. */
  spend(c: Context<AppEnv>, key: ResolvedKey, creator: boolean): Promise<void>;
  /** Takes what a route that names no workspace takes: the key's buckets, or the person's for a grant with none. */
  spendReach(c: Context<AppEnv>, door: Door, key: ResolvedKey | undefined): Promise<void>;
  /** Runs a route of this server as the key, through all of its checks; the answer is the route's own. */
  call(c: Context<AppEnv>, key: ResolvedKey, request: RouteCall): Promise<RouteAnswer>;
}

/**
 * Mounts one bearer endpoint at `path` behind the guards of a public route: no credential in the address, the address
 * bucket, and one request-log row. The handler decides the rest from the endpoint it is given. With `edge` the address
 * pays before the handler; without it, only for a call in which the handler found nobody.
 */
export function defineEndpoint(
  app: App,
  path: string,
  serve: (endpoint: Endpoint) => MiddlewareHandler<AppEnv>,
  { template = path, edge = false }: { readonly template?: string; readonly edge?: boolean } = {},
): void {
  const state = states.get(app);
  if (!state) throw new Error("createApp must run before defineEndpoint");
  const endpoint: Endpoint = {
    publicOrigin: state.publicOrigin,
    originPolicy: state.originPolicy,
    pool: state.pool,
    logger: state.logger,
    digest: state.auth.keyDigest,
    door: createDoorResolver(
      state.pool,
      keyDigestsOf(state.auth),
      state.publicOrigin,
      "mcp",
      state.auth.mailConfigured,
    ),
    spend: (c, key, creator) =>
      spendKey(c, state.auth.limiter, { keyId: key.keyId, creatorId: creator ? key.creatorId : null }),
    spendReach: (c, door, key) => spendReach(c, state.auth.limiter, door, key),
    call: async (c, key, request) => {
      const query = new URLSearchParams(request.query).toString();
      const headers = new Headers({ accept: "application/json" });
      if (request.body !== undefined) headers.set("content-type", "application/json");
      if (request.idempotencyKey !== undefined) headers.set("idempotency-key", request.idempotencyKey);
      if (request.ifMatch !== undefined) headers.set("if-match", request.ifMatch);
      const made = new Request(`${state.publicOrigin}${request.path}${query === "" ? "" : `?${query}`}`, {
        method: request.method,
        headers,
        ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
      });
      const answer = await internalCalls.run({ key, origin: "mcp" }, () => app.fetch(made, c.env));
      const text = await answer.text();
      return {
        status: answer.status,
        body: text === "" ? undefined : JSON.parse(text),
        headers: answer.headers,
      };
    },
  };
  const guards = edge
    ? [publicEdge(state.auth.limiter)]
    : [unprovenEdge(state.auth.limiter), refuseUrlCredential];
  app.all(
    path,
    bearerHeaders,
    refuseQueryCredential(state.publicOrigin),
    logRequests(state.requestLog, template),
    ...(guards as MiddlewareHandler[]),
    serve(endpoint),
  );
}

/** What a plug-in build gets to add routes: `defineRoute` bound to the app it extends, and no way to reach the app. */
export interface RouteRegister {
  readonly defineRoute: <
    B extends Shape | undefined = undefined,
    Q extends Shape = typeof noInput,
    P extends Shape | undefined = undefined,
    A extends Access = Access,
  >(
    spec: RouteSpec<B, Q, P, A>,
  ) => void;
}

export const registerFor = (app: App): RouteRegister => ({
  defineRoute: (spec) => defineRoute(app, spec),
});
