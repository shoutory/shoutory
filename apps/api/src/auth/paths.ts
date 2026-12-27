import { passwordPolicy } from "@shoutory/core/password";
import { z } from "zod";
import { nameOf } from "../names.js";
import { SOCIAL_PROVIDERS } from "./social-credentials.js";

export const AUTH_BASE = "/api/auth";

// What counts as an address, typed here or handed over by a sign-in provider.
export const emailAddress = z.email().max(320);
// A password that is only checked against the stored one (sign-in, confirmation) has a bound and no policy.
const password = z.string().min(1).max(128);
const userOut = z.object({ name: z.string(), email: z.string(), emailVerified: z.boolean() });
const status = z.object({ status: z.boolean() });
const personName = nameOf(100);
const code = z.string().regex(/^\d{6}$/);
const socialProvider = z.enum(SOCIAL_PROVIDERS);
// A device code as a person types it: the set of letters, any case, with or without a hyphen.
const typedCode = z.string().min(1).max(32);

type AuthPolicy = "public" | "session" | "step_up";

export interface AuthPath {
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly policy: AuthPolicy;
  /** Our own handler: the library's route of this name (if any) is disabled and the library is called in process. */
  readonly ours: boolean;
  readonly body?: z.ZodType<Record<string, unknown>>;
  /** Allowlist of the library's 2xx answer: unknown keys, `token` among them, are dropped. */
  readonly answer?: z.ZodType<unknown>;
  readonly forced?: Readonly<Record<string, unknown>>;
  /** A provider adds its own query parameters to the address it sends the browser back to. */
  readonly looseQuery?: boolean;
  /** A program calls it with a form body and no cookie (the OAuth token endpoint). */
  readonly form?: boolean;
  /** A program calls it with a JSON body and no cookie (dynamic client registration); the handler reads the body. */
  readonly json?: boolean;
}

const sessionOut = z.object({ user: userOut.extend({ id: z.string() }) });
const challengeOut = z.object({ twoFactorRedirect: z.literal(true) });
const confirm = z.strictObject({ password });

const post = (
  path: string,
  policy: AuthPolicy,
  body: AuthPath["body"],
  answer: AuthPath["answer"],
): AuthPath => ({
  method: "POST",
  path: `${AUTH_BASE}${path}`,
  policy,
  ours: false,
  ...(body ? { body } : {}),
  ...(answer ? { answer } : {}),
});

// The second factor: enrolment and its management need a recent step-up; the two checks of a code are public
// because a sign-in challenge has no session yet (our hook finds the user from the challenge cookie).
const SECOND_FACTOR_PATHS: readonly AuthPath[] = [
  post(
    "/two-factor/enable",
    "step_up",
    confirm,
    z.object({ method: z.literal("totp"), totpURI: z.string(), backupCodes: z.array(z.string()) }),
  ),
  post("/two-factor/disable", "step_up", confirm, status),
  post("/two-factor/get-totp-uri", "step_up", confirm, z.object({ totpURI: z.string() })),
  post(
    "/two-factor/generate-backup-codes",
    "step_up",
    confirm,
    z.object({ status: z.boolean(), backupCodes: z.array(z.string()) }),
  ),
  post("/two-factor/verify-totp", "public", z.strictObject({ code }), z.object({ user: userOut })),
  post(
    "/two-factor/verify-backup-code",
    "public",
    z.strictObject({ code: z.string().min(1).max(64) }),
    z.object({ user: userOut }),
  ),
];

const PASSWORD_PATHS: readonly AuthPath[] = [
  post("/verify-password", "session", confirm, status),
  {
    ...post(
      "/change-password",
      "step_up",
      z.strictObject({ currentPassword: password, newPassword: passwordPolicy }),
      z.object({ user: userOut }),
    ),
    forced: { revokeOtherSessions: true },
  },
  post("/request-password-reset", "public", z.strictObject({ email: emailAddress }), status),
  {
    method: "POST",
    path: `${AUTH_BASE}/invite/join`,
    policy: "public",
    ours: true,
    body: z.strictObject({
      kind: z.enum(["workspace", "organization"]),
      token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
      name: personName,
      password: passwordPolicy,
    }),
  },
  {
    method: "POST",
    path: `${AUTH_BASE}/invite/peek`,
    policy: "public",
    ours: true,
    body: z.strictObject({
      kind: z.enum(["workspace", "organization"]),
      token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    }),
  },
  {
    method: "POST",
    path: `${AUTH_BASE}/choose-password`,
    policy: "public",
    ours: true,
    body: z.strictObject({ token: z.string().min(1).max(256), newPassword: passwordPolicy }),
  },
  post(
    "/reset-password",
    "public",
    z.strictObject({ token: z.string().min(1).max(256), newPassword: passwordPolicy }),
    status,
  ),
];

export const AUTH_PATHS: readonly AuthPath[] = [
  {
    method: "POST",
    path: `${AUTH_BASE}/sign-up/email`,
    policy: "public",
    ours: false,
    body: z.strictObject({
      name: personName,
      email: emailAddress,
      password: passwordPolicy,
      invitation_token: z
        .string()
        .regex(/^[A-Za-z0-9_-]+$/)
        .max(128)
        .optional(),
    }),
    answer: z.object({ user: userOut }),
  },
  {
    method: "POST",
    path: `${AUTH_BASE}/sign-in/email`,
    policy: "public",
    ours: false,
    body: z.strictObject({ email: emailAddress, password }),
    answer: z.union([sessionOut, challengeOut]),
  },
  {
    method: "POST",
    path: `${AUTH_BASE}/sign-out`,
    policy: "session",
    ours: false,
    body: z.strictObject({}),
    answer: z.object({ success: z.boolean() }),
  },
  {
    method: "POST",
    path: `${AUTH_BASE}/send-verification-email`,
    policy: "public",
    ours: true,
    // The password, where the screen still holds it, tells the account's owner from whoever only knows the address.
    body: z.strictObject({ email: emailAddress, password: password.optional() }),
  },
  {
    method: "POST",
    path: `${AUTH_BASE}/verify-email`,
    policy: "public",
    ours: true,
    body: z.strictObject({ token: z.string().min(1).max(2048) }),
  },
  {
    method: "POST",
    path: `${AUTH_BASE}/sign-in/magic-link`,
    policy: "public",
    ours: true,
    body: z.strictObject({ email: emailAddress }),
  },
  {
    method: "POST",
    path: `${AUTH_BASE}/magic-link/confirm`,
    policy: "public",
    ours: true,
    body: z.strictObject({ token: z.string().min(1).max(2048) }),
  },
  ...SECOND_FACTOR_PATHS,
  ...PASSWORD_PATHS,
  {
    method: "POST",
    path: `${AUTH_BASE}/email-change`,
    policy: "step_up",
    ours: true,
    body: z.strictObject({ newEmail: emailAddress }),
  },
  {
    method: "POST",
    path: `${AUTH_BASE}/email-change/confirm`,
    policy: "session",
    ours: true,
    body: z.strictObject({ token: z.string().min(1).max(256) }),
  },
  {
    method: "POST",
    path: `${AUTH_BASE}/admin-link`,
    policy: "public",
    ours: true,
    body: z.strictObject({
      token: z.string().min(1).max(256),
      name: personName.optional(),
      email: emailAddress.optional(),
      password: passwordPolicy.optional(),
    }),
  },
  { method: "GET", path: `${AUTH_BASE}/get-session`, policy: "session", ours: true },
  {
    method: "POST",
    path: `${AUTH_BASE}/profile`,
    policy: "session",
    ours: true,
    body: z.strictObject({ name: personName }),
  },
  { method: "GET", path: `${AUTH_BASE}/social/providers`, policy: "public", ours: true },
  {
    method: "POST",
    path: `${AUTH_BASE}/social/start`,
    policy: "public",
    ours: true,
    body: z.strictObject({ provider: socialProvider }),
  },
  {
    method: "POST",
    path: `${AUTH_BASE}/sso/discover`,
    policy: "public",
    ours: true,
    body: z.strictObject({ email: emailAddress }),
  },
  {
    method: "POST",
    path: `${AUTH_BASE}/sso/start`,
    policy: "public",
    ours: true,
    body: z.strictObject({ email: emailAddress }),
  },
  {
    method: "POST",
    path: `${AUTH_BASE}/social/link`,
    policy: "step_up",
    ours: true,
    body: z.strictObject({ provider: socialProvider }),
  },
  {
    method: "POST",
    path: `${AUTH_BASE}/social/unlink`,
    policy: "step_up",
    ours: true,
    body: z.strictObject({ accountId: z.uuid() }),
  },
  { method: "GET", path: `${AUTH_BASE}/social/accounts`, policy: "session", ours: true },
  { method: "GET", path: `${AUTH_BASE}/callback/{id}`, policy: "public", ours: true, looseQuery: true },
  { method: "GET", path: `${AUTH_BASE}/oauth2/authorize`, policy: "public", ours: false, looseQuery: true },
  { method: "POST", path: `${AUTH_BASE}/oauth2/token`, policy: "public", ours: false, form: true },
  { method: "POST", path: `${AUTH_BASE}/device/code`, policy: "public", ours: true, form: true },
  { method: "POST", path: `${AUTH_BASE}/oauth2/revoke`, policy: "public", ours: true, form: true },
  {
    method: "POST",
    path: `${AUTH_BASE}/device/lookup`,
    policy: "session",
    ours: true,
    body: z.strictObject({ user_code: typedCode }),
  },
  {
    method: "POST",
    path: `${AUTH_BASE}/device/approve`,
    policy: "session",
    ours: true,
    body: z.strictObject({ user_code: typedCode, workspace_ids: z.array(z.uuid()).min(1).max(50) }),
  },
  {
    method: "POST",
    path: `${AUTH_BASE}/device/deny`,
    policy: "session",
    ours: true,
    body: z.strictObject({ user_code: typedCode }),
  },
  { method: "POST", path: `${AUTH_BASE}/oauth2/register`, policy: "public", ours: true, json: true },
  {
    method: "GET",
    path: `${AUTH_BASE}/.well-known/oauth-authorization-server`,
    policy: "public",
    ours: false,
  },
  {
    method: "POST",
    path: `${AUTH_BASE}/oauth2/consent`,
    policy: "session",
    ours: false,
    body: z.strictObject({
      accept: z.boolean(),
      oauth_query: z.string().min(1).max(4096),
      workspace_ids: z.array(z.uuid()).min(1).max(50).optional(),
      decide_approvals: z.boolean().optional(),
    }),
  },
  { method: "GET", path: `${AUTH_BASE}/two-factor/status`, policy: "session", ours: true },
  { method: "GET", path: `${AUTH_BASE}/sessions`, policy: "session", ours: true },
  {
    method: "POST",
    path: `${AUTH_BASE}/sessions/revoke`,
    policy: "session",
    ours: true,
    body: z.strictObject({ id: z.uuid() }),
  },
  {
    method: "POST",
    path: `${AUTH_BASE}/sessions/revoke-others`,
    policy: "session",
    ours: true,
    body: z.strictObject({}),
  },
];

// Every other path of the pinned library: it answers these with a plain 404 even if a request reaches it,
// and the app never forwards them.
export const DISABLED_PATHS: readonly string[] = [
  "/get-session",
  "/verify-email",
  "/send-verification-email",
  "/list-sessions",
  "/revoke-session",
  "/revoke-sessions",
  "/revoke-other-sessions",
  "/sign-in/social",
  "/sign-in/magic-link",
  "/magic-link/verify",
  "/callback/:id",
  "/reset-password/:token",
  "/two-factor/send-otp",
  "/two-factor/verify-otp",
  "/change-email",
  "/update-user",
  "/update-session",
  "/delete-user",
  "/delete-user/callback",
  "/list-accounts",
  "/link-social",
  "/unlink-account",
  "/get-access-token",
  "/refresh-token",
  "/account-info",
  "/ok",
  "/error",
  "/.well-known/openid-configuration",
  "/oauth2/continue",
  "/oauth2/register",
  "/oauth2/introspect",
  "/oauth2/revoke",
  "/oauth2/userinfo",
  "/oauth2/end-session",
  "/oauth2/end-session/confirm",
  "/oauth2/client/rotate-keys",
  "/oauth2/create-client",
  "/oauth2/update-client",
  "/oauth2/delete-client",
  "/oauth2/get-client",
  "/oauth2/get-clients",
  "/oauth2/public-client",
  "/oauth2/public-client-prelogin",
  "/oauth2/client/rotate-secret",
  "/oauth2/get-consent",
  "/oauth2/get-consents",
  "/oauth2/update-consent",
  "/oauth2/delete-consent",
  "/admin/oauth2/create-client",
  "/admin/oauth2/update-client",
  "/admin/oauth2/resources",
  "/admin/oauth2/resources/:identifier",
  "/admin/oauth2/resources/:identifier/clients/:client_id",
  // The device grant: `/device/token` would mint a session token, so none of these is served by the library.
  "/device",
  "/device/approve",
  "/device/code",
  "/device/deny",
  "/device/token",
];
