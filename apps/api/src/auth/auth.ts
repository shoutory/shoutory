import { cimd } from "@better-auth/cimd";
import { queueAfterTransactionHook } from "@better-auth/core/context";
import type { AuditAction } from "@shoutory/core/audit/actions";
import type { SealedSecret } from "@shoutory/core/crypto";
import { pepperDigest } from "@shoutory/core/crypto/digest";
import type { KeyProvider } from "@shoutory/core/keys";
import type { AppPool, AuthDb } from "@shoutory/db/pool";
import {
  authAccount,
  authDeviceCode,
  authOauthAccessToken,
  authOauthClient,
  authOauthClientResource,
  authOauthConsent,
  authOauthRefreshToken,
  authOauthResource,
  authSession,
  authTwoFactor,
  authUser,
  authVerification,
} from "@shoutory/db/schema";
import type { EgressRequest, EgressResponse } from "@shoutory/provider-sdk/egress";
import { createOperatorPolicy, type OperatorPolicy } from "@shoutory/provider-sdk/egress/policy";
import { APIError, type BetterAuthOptions } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { betterAuth } from "better-auth/minimal";
import { magicLink } from "better-auth/plugins/magic-link";
import { twoFactor } from "better-auth/plugins/two-factor";
import { Refusal } from "../errors/refusal.js";
import type { RouteAuth } from "../http/define-route.js";
import type { Logger } from "../logging/logger.js";
import { mailLanguage } from "../mail/chosen-language.js";
import { enqueueMail, type MailDeps, type MailInput } from "../mail/enqueue.js";
import { type AccountSecurityEvent, type MailLocale, mailLocale, requestLocale } from "../mail/templates.js";
import { createRateLimiter } from "../public/v1/rate-limit.js";
import { keyDigest } from "./api-key.js";
import { OAUTH_STATE_COOKIE, SESSION_COOKIE, TWO_FACTOR_COOKIE } from "./cookie.js";
import { SUSPENDED_CODE } from "./error-map.js";
import { createPasswordGuard, type PasswordGuard } from "./hibp.js";
import { createKnownBrowsers, type KnownBrowsers } from "./known-browser.js";
import { boundTokenDigest, linkSecondFactor, MAGIC_LINK_SECONDS } from "./magic-link.js";
import { cimdOptions } from "./oauth-provider/cimd.js";
import { digestDeviceCodes } from "./oauth-provider/device-code-store.js";
import { devicePlugin } from "./oauth-provider/device-plugin.js";
import { audiencesOf, oauthProviderPlugin, signedScopesOf } from "./oauth-provider/provider.js";
import { type RegistrationAudit, registrationAudit } from "./oauth-provider/registration-audit.js";
import { DISABLED_PATHS } from "./paths.js";
import { readSession, type SessionResolver } from "./session-check.js";
import { digestSessionTokens } from "./session-token.js";
import { keepMailFailure, signupAllowed } from "./signup-gate.js";
import {
  noteAccountCreated,
  noteUserCreated,
  type Deps as SocialDeps,
  socialProviders,
  socialSignupOpen,
  withoutProviderTokens,
} from "./social.js";
import { createSocialAccounts, type SocialAccounts } from "./social-accounts.js";
import { createSocialCredentials, type SocialCredentials } from "./social-credentials.js";
import { ssoRequired } from "./sso/enforcement.js";
import { ssoPlugin } from "./sso/plugin.js";
import type { SsoConfig } from "./sso/provider.js";
import { createStepUp, type StepUp } from "./step-up.js";
import { createThrottle, type Throttle } from "./throttle.js";
import { secondFactorThrottle } from "./two-factor.js";

// The auth library reads the client address only from this header.
export const CLIENT_IP_HEADER = "x-shoutory-client-ip";

const SESSION_SECONDS = 7 * 24 * 60 * 60;
const SESSION_REFRESH_SECONDS = 24 * 60 * 60;
const SCHEMA = {
  user: authUser,
  session: authSession,
  account: authAccount,
  verification: authVerification,
  twoFactor: authTwoFactor,
  oauthClient: authOauthClient,
  oauthResource: authOauthResource,
  oauthClientResource: authOauthClientResource,
  oauthRefreshToken: authOauthRefreshToken,
  oauthAccessToken: authOauthAccessToken,
  oauthConsent: authOauthConsent,
  deviceCode: authDeviceCode,
};
const ISSUER = "Shoutory";
// The policy counts code points (15 to 128); the library counts UTF-16 units, so its bound stays above ours.
const LIBRARY_MAX_PASSWORD = 256;

export interface AuthOptions {
  readonly publicOrigin: string;
  readonly secret: string;
  readonly pepper: SealedSecret;
  readonly previousPeppers?: readonly SealedSecret[];
  readonly keys: KeyProvider;
  readonly db: AuthDb;
  /** `false` on an instance with no mail server; absent, mail is set up. */
  readonly mailConfigured?: boolean;
  /** The `shoutory_auth` role: throttle buckets, the admin link and the mail queue. */
  readonly pool: AppPool;
  /** The `shoutory_app` role: a user reads their own re-check mark through it. */
  readonly appPool: AppPool;
  readonly fetch: (request: EgressRequest) => Promise<EgressResponse>;
  /** Bound to the GitHub API host: the profile and address calls of a GitHub sign-in. */
  readonly githubFetch: (request: EgressRequest) => Promise<EgressResponse>;
  /** The egress fetch of a company sign-in: discovery, keys, token and user-info calls, redirects refused. */
  readonly ssoFetch?: typeof fetch;
  /** The egress client that fetches the client document of an AI app named by an address; absent, none is fetched. */
  readonly clientMetadataFetch?: (request: EgressRequest) => Promise<EgressResponse>;
  /** The operator's egress policy; absent, the one with no private range allowed. */
  readonly ssoOperator?: OperatorPolicy;
  /** Reads the TXT records of a name through the egress client; absent, a domain cannot be checked. */
  readonly ssoResolveTxt?: (name: string) => Promise<string[]>;
  readonly logger: Logger;
  readonly now?: () => number;
}

export type BetterAuthInstance = ReturnType<typeof createLibrary>;

export interface AuthService extends RouteAuth {
  readonly library: BetterAuthInstance;
  readonly publicOrigin: string;
  readonly throttle: Throttle;
  /** The audit rows of a client that registers itself with no session. */
  readonly registrationAudit: RegistrationAudit;
  readonly mail: MailDeps;
  /** Whether a queued mail can ever leave. Every path that only mail can finish asks first. */
  readonly mailConfigured: boolean;
  readonly stepUp: StepUp;
  readonly knownBrowsers: KnownBrowsers;
  readonly passwords: PasswordGuard;
  /** The operator's Google and GitHub credentials, cached for a short time. */
  readonly social: SocialCredentials;
  readonly logger: Logger;
  readonly socialAccounts: SocialAccounts;
  /** What a company sign-in reaches the outside with. */
  readonly sso: SsoRuntime;
  /** The `shoutory_app` role, for a step a new account takes as itself before it has a session. */
  readonly appPool: AppPool;
  signupGate(email: string): Promise<boolean>;
  /**
   * The sign-up answer is the same open or closed, so a caller cannot learn which addresses exist; the mail goes
   * to the address owner instead.
   */
  notifySignupClosed(email: string, locale: MailLocale): Promise<void>;
  /** A sign-in link was asked for an address no account uses: the address owner is told, and nothing else happens. */
  notifyNoAccount(email: string, locale: MailLocale): Promise<void>;
  /**
   * A change to the person's sign-in factors is told by mail, in the language of their profile. The mail has no link
   * and no bell item: an intruder holding the session must not be the only one who hears it.
   */
  notifyAccountSecurity(userId: string, email: string, event: AccountSecurityEvent): Promise<void>;
  /** The keyed digest the audit log stores, never the address itself. */
  ipHmac(clientAddress: string): Buffer;
  /** The keyed digest of a person's, workspace's or organization's id that the erasure ledger keeps instead of the id. */
  subjectHmac(subjectId: string): Buffer;
  now(): number;
  /** The scopes of a signed authorization request, or nothing when its signature or expiry fails. */
  signedScopes(oauthQuery: string): Promise<string[] | null>;
  bucketKey(scope: string, subject: string): string;
  /** A failed write answers 503: an identity proof is never granted without its record. */
  audit(entry: AuditEntry): Promise<void>;
}

interface SsoRuntime {
  readonly operator: OperatorPolicy;
  readonly fetch: typeof fetch | undefined;
  readonly resolveTxt: ((name: string) => Promise<string[]>) | undefined;
  /** The auth role: the steps of a company sign-in that run before a session exists. */
  readonly pool: AuthOptions["pool"];
  /** One organization's provider with its secret open, or nothing when it is gone or its secret cannot be opened. */
  readonly provider: (providerId: string) => Promise<SsoConfig | undefined>;
}

const noEgress: typeof fetch = () => Promise.reject(new TypeError("no egress is configured"));
const noMetadataFetch = (): Promise<EgressResponse> =>
  Promise.reject(new TypeError("no egress is configured"));

export interface AuditEntry {
  readonly action: Extract<AuditAction, `auth.${string}`>;
  readonly userId: string;
  readonly method: "password" | "totp" | "backup_code" | "magic_link" | "social" | "sso";
  /** The provider of a social sign-in, link or unlink. */
  readonly provider?: string;
  readonly requestId: string;
  readonly clientAddress: string;
}

type QueuedMail = Omit<MailInput, "workspaceId" | "vars"> & { readonly vars?: MailInput["vars"] };
const SESSION = {
  expiresIn: SESSION_SECONDS,
  updateAge: SESSION_REFRESH_SECONDS,
  cookieCache: { enabled: false },
  // The Drizzle key of the column `ip_hmac`: the adapter resolves a field through the table's keys.
  fields: { ipAddress: "ipHmac" },
} satisfies BetterAuthOptions["session"];

const COOKIE = { secure: true, path: "/", httpOnly: true, sameSite: "lax" } as const;
const ADVANCED = {
  // The id column has a database default; the library omits the id and reads the row back with RETURNING.
  database: { generateId: false },
  // Never `true`: with it (or an https base URL) the library prefixes `__Secure-` in front of `__Host-`.
  useSecureCookies: false,
  disableOriginCheck: false,
  disableCSRFCheck: false,
  defaultCookieAttributes: COOKIE,
  cookies: {
    session_token: { name: SESSION_COOKIE, attributes: COOKIE },
    two_factor: { name: TWO_FACTOR_COOKIE, attributes: COOKIE },
    state: { name: OAUTH_STATE_COOKIE, attributes: COOKIE },
  },
  ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
} satisfies BetterAuthOptions["advanced"];

interface Effects {
  queue(mail: QueuedMail): Promise<void>;
  setLocale(userId: string, locale: MailLocale): Promise<void>;
  localeOf(userId: string): Promise<MailLocale>;
  /** The language of a mail to an account's address. */
  languageFor(email: string, headers: Headers | undefined): Promise<MailLocale>;
}

type HookContext = { request?: Request | undefined; headers?: Headers | undefined } | null;

// The account row is written inside the library's transaction, so the profile row, which points at it, is written once
// that transaction has committed. The language is the one of the request that caused the account or the session.
const writeLocale = (effects: Effects, userId: string, context: HookContext): Promise<void> =>
  queueAfterTransactionHook(() =>
    effects.setLocale(userId, requestLocale(context?.request?.headers ?? context?.headers)),
  );

/**
 * The mail is queued after the sign-up's transaction commits: the queue then asks the pool for a connection while the
 * transaction no longer holds one. A failing enqueue still fails the sign-up instead of being answered as a success.
 */
const afterCommit = (
  { queue, languageFor }: Effects,
  mail: Omit<QueuedMail, "locale">,
  headers: Headers | undefined,
): Promise<void> =>
  queueAfterTransactionHook(async () =>
    languageFor(mail.recipient, headers)
      .then((locale) => queue({ ...mail, locale }))
      .catch(keepMailFailure),
  );

// The token rides in the link's fragment, so it never reaches a server log. The library passes the request
// when one caused the mail; without one the mail is in English.
export const pageLinkOn =
  (publicOrigin: string) =>
  (path: string, token?: string): string =>
    `${publicOrigin}${path}${token ? `#token=${token}` : ""}`;

function mailOptions(effects: Effects, { publicOrigin, mailConfigured = true }: AuthOptions) {
  const { queue, languageFor } = effects;
  const pageLink = pageLinkOn(publicOrigin);
  return {
    emailAndPassword: {
      enabled: true,
      // With no mail nobody can confirm an address, and a person who joined by a copied link must still sign in.
      requireEmailVerification: mailConfigured,
      revokeSessionsOnPasswordReset: true,
      resetPasswordTokenExpiresIn: 60 * 60,
      maxPasswordLength: LIBRARY_MAX_PASSWORD,
      onExistingUserSignUp: async ({ user }: { user: { email: string } }, request?: Request) =>
        afterCommit(
          effects,
          { recipient: user.email, template: "existing_account_notice", link: pageLink("/auth/sign-in") },
          request?.headers,
        ),
      // No transaction here: the library swallows a failing callback and answers alike for any email.
      sendResetPassword: async (
        { user, token }: { user: { email: string }; token: string },
        request?: Request,
      ) =>
        queue({
          recipient: user.email,
          template: "reset_password",
          locale: await languageFor(user.email, request?.headers),
          link: pageLink("/auth/reset", token),
        }),
    },
    emailVerification: {
      sendVerificationEmail: async (
        { user, token }: { user: { email: string }; token: string },
        request?: Request,
      ) =>
        afterCommit(
          effects,
          { recipient: user.email, template: "verify_email", link: pageLink("/auth/verify", token) },
          request?.headers,
        ),
    },
  };
}

// No sign-up of its own: a link for an unknown address is never minted, and the plugin creates no user.
function magicLinkPlugin(options: AuthOptions, { queue, languageFor }: Effects) {
  return magicLink({
    expiresIn: MAGIC_LINK_SECONDS,
    disableSignUp: true,
    storeToken: { type: "custom-hasher", hash: async (token) => boundTokenDigest(options.pepper, token) },
    sendMagicLink: async ({ email, token }, context?: HookContext) =>
      queue({
        recipient: email,
        template: "magic_link",
        locale: await languageFor(email, context?.request?.headers ?? context?.headers),
        link: pageLinkOn(options.publicOrigin)("/auth/link", token),
      }),
  });
}

// An existing account takes a provider only through an address both sides have verified, never by a trusted-provider
// shortcut, and never with a different address.
const ACCOUNT = {
  accountLinking: {
    enabled: true,
    trustedProviders: [],
    allowDifferentEmails: false,
    requireLocalEmailVerified: true,
  },
  updateAccountOnSignIn: false,
} satisfies BetterAuthOptions["account"];

function sessionHooks(options: AuthOptions, effects: Effects) {
  return {
    create: {
      // The one place every way of signing in passes: a suspended person gets no session, whichever way they came.
      before: async (session: { userId: string; ipAddress?: string | null | undefined }) => {
        const asked = await options.pool.query<{ suspended: boolean }>(
          "SELECT app.user_suspended($1) AS suspended",
          [session.userId],
        );
        if (asked.rows[0]?.suspended === true) {
          throw new APIError("FORBIDDEN", { code: SUSPENDED_CODE, message: "the account is suspended" });
        }
        return {
          data: {
            ipAddress: session.ipAddress
              ? pepperDigest(options.pepper, "session_ip", session.ipAddress)
              : null,
          },
        };
      },
      // No profile call exists yet for a language switcher, so each sign-in writes the language.
      after: async (session: { userId: string }, context: HookContext | null) => {
        await options.pool.query("SELECT app.user_sign_in_note($1)", [session.userId]);
        await writeLocale(effects, session.userId, context);
      },
    },
  };
}

// Neither a session token nor a device code is stored as it was presented.
const databaseOf = (options: AuthOptions) =>
  digestDeviceCodes(
    digestSessionTokens(drizzleAdapter(options.db, { provider: "pg", schema: SCHEMA, transaction: true })),
    options.pepper,
  );

function createLibrary(
  options: AuthOptions,
  effects: Effects,
  throttle: Throttle,
  social: SocialDeps,
  sso: ReturnType<typeof ssoPlugin>["plugin"],
  audit: RegistrationAudit,
) {
  return betterAuth({
    baseURL: options.publicOrigin,
    secret: options.secret,
    trustedOrigins: [options.publicOrigin],
    database: databaseOf(options),
    disabledPaths: [...DISABLED_PATHS],
    ...mailOptions(effects, options),
    plugins: [
      twoFactor({ issuer: ISSUER, backupCodeOptions: { storeBackupCodes: "encrypted" } }),
      magicLinkPlugin(options, effects),
      sso,
      oauthProviderPlugin(audiencesOf(options.publicOrigin)),
      devicePlugin(options.publicOrigin),
      cimd(
        cimdOptions({
          fetch: options.clientMetadataFetch ?? noMetadataFetch,
          throttle,
          pool: options.pool,
          audit,
          logger: options.logger,
        }),
      ),
    ],
    hooks: { before: secondFactorThrottle(throttle), after: linkSecondFactor },
    verification: { storeIdentifier: "hashed" },
    session: SESSION,
    socialProviders: socialProviders(social),
    account: ACCOUNT,
    rateLimit: { enabled: false },
    telemetry: { enabled: false },
    onAPIError: { throw: true },
    advanced: ADVANCED,
    databaseHooks: {
      user: {
        create: {
          before: async (user) =>
            signupAllowed(user.email) || socialSignupOpen(user.email) ? undefined : false,
          after: async (user, context) => {
            noteUserCreated();
            await writeLocale(effects, user.id, context);
          },
        },
      },
      account: {
        create: {
          before: async (account) => withoutProviderTokens(account),
          after: async (account) => noteAccountCreated(account.userId),
        },
        update: { before: async (account) => withoutProviderTokens(account) },
      },
      session: sessionHooks(options, effects),
    },
    logger: {
      level: "warn",
      // The arguments are named so none shadows the log's own keys.
      log: (level, message, ...args) =>
        (level === "error" ? options.logger.error : options.logger.warn)({ args }, message),
    },
  });
}

const sessionResolver =
  (library: BetterAuthInstance, options: AuthOptions, now: () => number): SessionResolver =>
  (headers) =>
    readSession(library, headers, {
      now,
      confirmedOnly: options.mailConfigured ?? true,
      ssoCap: async (sessionId) => {
        const found = await options.pool.query<{ cap: Date | null }>(
          "SELECT app.sso_session_cap($1) AS cap",
          [sessionId],
        );
        return found.rows[0]?.cap ?? null;
      },
    });

// Mails with no secret in them: the link is the sign-in screen.
const notices = ({ queue }: Effects, link: string) => ({
  notifySignupClosed: (recipient: string, locale: MailLocale) =>
    queue({ recipient, template: "signup_closed_notice", locale, link }),
  notifyNoAccount: (recipient: string, locale: MailLocale) =>
    queue({ recipient, template: "magic_link_unknown_notice", locale, link }),
});

const accountSecurity =
  ({ queue, localeOf }: Effects) =>
  async (userId: string, recipient: string, event: AccountSecurityEvent) =>
    queue({
      recipient,
      template: "account_security",
      locale: await localeOf(userId),
      vars: { event },
    });

const signupGateOf = (pool: AuthOptions["pool"]) => async (email: string) => {
  const answer = await pool.query("SELECT app.signup_gate($1) AS open", [email]);
  return answer.rows[0]?.open === true;
};

// Its own purpose keeps this digest apart from the `session_ip` one.
const auditIpHmac = (pepper: AuthOptions["pepper"]) => (address: string) =>
  Buffer.from(pepperDigest(pepper, "audit_ip", address), "hex");

const erasureSubjectHmac = (pepper: AuthOptions["pepper"]) => (id: string) =>
  Buffer.from(pepperDigest(pepper, "erasure_subject", id), "hex");

const effectsOf = (options: AuthOptions, deps: MailDeps): Effects => ({
  queue: async (mail) => {
    await enqueueMail(options.pool, { workspaceId: null, vars: {}, ...mail }, deps);
  },
  setLocale: async (userId, locale) => {
    await options.pool.query("SELECT app.user_locale_set($1, $2)", [userId, locale]);
  },
  localeOf: async (userId) => {
    const answer = await options.pool.query("SELECT app.user_locale_of($1) AS locale", [userId]);
    return mailLocale(String(answer.rows[0]?.locale ?? "en"));
  },
  languageFor: (email, headers) => mailLanguage(options.pool, email, headers),
});

// The library with the company sign-in plugin in it, and what the routes need to reach the same provider.
function libraryWithSso(
  options: AuthOptions,
  parts: {
    effects: Effects;
    throttle: Throttle;
    social: SocialCredentials;
    now: () => number;
    audit: RegistrationAudit;
  },
  signupGate: (email: string) => Promise<boolean>,
) {
  const operator = options.ssoOperator ?? createOperatorPolicy({ allowCidrs: [] });
  const company = ssoPlugin({
    pool: options.pool,
    keys: options.keys,
    fetch: options.ssoFetch ?? noEgress,
    operator,
    now: parts.now,
  });
  const library = createLibrary(
    options,
    parts.effects,
    parts.throttle,
    {
      credentials: parts.social,
      githubFetch: options.githubFetch,
      gate: signupGate,
      enforced: (email) => ssoRequired(options.pool, email),
      now: parts.now,
      publicOrigin: options.publicOrigin,
    },
    company.plugin,
    parts.audit,
  );
  const sso: SsoRuntime = {
    operator,
    fetch: options.ssoFetch,
    resolveTxt: options.ssoResolveTxt,
    provider: company.config,
    pool: options.pool,
  };
  return { library, sso };
}

// A failed write answers 503: an identity proof is never granted without its record.
const auditWriter =
  (pool: AuthOptions["pool"], ipHmac: (address: string) => Buffer): AuthService["audit"] =>
  async ({ action, userId, method, provider, requestId, clientAddress }) => {
    try {
      await pool.query("SELECT app.audit_insert_instance($1, 'user', $2, $3, $4, $5)", [
        action,
        userId,
        requestId,
        ipHmac(clientAddress),
        JSON.stringify(provider === undefined ? { method } : { method, provider }),
      ]);
    } catch (error) {
      throw new Refusal("service_unavailable", "the audit write failed", {
        cause: error,
        details: { cause: "audit_unavailable" },
      });
    }
  };

export function createAuth(options: AuthOptions): AuthService {
  const deps = { keys: options.keys, pepper: options.pepper, previousPeppers: options.previousPeppers };
  const effects = effectsOf(options, deps);
  const throttle = createThrottle(options.pool, options.pepper);
  const now = options.now ?? Date.now;
  const social = createSocialCredentials(options.pool, options.keys, options.logger, now);
  const signupGate = signupGateOf(options.pool);
  const ipHmac = auditIpHmac(options.pepper);
  const audit = registrationAudit(options.pool, ipHmac, throttle);
  const { library, sso } = libraryWithSso(options, { effects, throttle, social, now, audit }, signupGate);
  const stepUp = createStepUp(options.pool);
  return {
    library,
    publicOrigin: options.publicOrigin,
    throttle,
    mail: deps,
    appPool: options.appPool,
    mailConfigured: options.mailConfigured ?? true,
    stepUp,
    knownBrowsers: createKnownBrowsers(options.pool, options.pepper),
    passwords: createPasswordGuard(options),
    social,
    logger: options.logger,
    socialAccounts: createSocialAccounts(options.pool),
    registrationAudit: audit,
    sso,
    resolveSession: sessionResolver(library, options, now),
    keyDigest: (secret) => keyDigest(options.pepper, secret),
    olderKeyDigests: (secret) => (options.previousPeppers ?? []).map((older) => keyDigest(older, secret)),
    limiter: createRateLimiter({ pool: options.pool, pepper: options.pepper }),
    requireStepUp: (session) => stepUp.require(session),
    spendPortalRead: async (address) => {
      await throttle.spendIp("portal_read", address);
    },
    signupGate,
    ...notices(effects, `${options.publicOrigin}/auth/sign-in`),
    notifyAccountSecurity: accountSecurity(effects),
    ipHmac,
    subjectHmac: erasureSubjectHmac(options.pepper),
    now,
    signedScopes: (oauthQuery) => signedScopesOf(oauthQuery, options.secret),
    bucketKey: (scope, subject) => pepperDigest(options.pepper, scope, subject),
    audit: auditWriter(options.pool, ipHmac),
  };
}
