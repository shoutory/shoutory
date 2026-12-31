import { createHash, createHmac, randomUUID } from "node:crypto";
import type { AuditKeys } from "@shoutory/core/audit/signing";
import { open, SealedSecret, type StoredSecret } from "@shoutory/core/crypto";
import type { Entitlements } from "@shoutory/core/entitlements";
import { EnvKeyProvider, type KeyProvider } from "@shoutory/core/keys";
import type { StorageDriver } from "@shoutory/core/storage";
import { createAppPool, createAuthDb } from "@shoutory/db/pool";
import { cloneTemplate, readTestEnv, type TestDatabase, withAdminClient } from "@shoutory/db/testing";
import type { EgressRequest, EgressResponse } from "@shoutory/provider-sdk/egress";
import { EgressError } from "@shoutory/provider-sdk/egress/errors";
import { inject } from "vitest";
import { type AppOptions, createApp } from "../../../src/app.js";
import { type AuthService, createAuth } from "../../../src/auth/auth.js";
import { createLogger } from "../../../src/logging/logger.js";
import { emailLinkAad } from "../../../src/mail/enqueue.js";
import type { RateLimiter } from "../../../src/public/v1/rate-limit.js";
import { createEventHub, type EventHub } from "../../../src/realtime/hub.js";
import { plantAbsentAdmin } from "../../support/instance-admin.js";
import { SocialFake } from "./social-fake.js";

export const env = readTestEnv();
export const ORIGIN = "https://app.example.test";
export const PASSWORD = "password-test-1234";

// One valid-looking body per non-GET path of the authentication mount, so a refusal is the guard's and not the schema's.
export const SAMPLE: Record<string, unknown> = {
  "/api/auth/sign-up/email": { name: "Test", email: "table-1@example.test", password: PASSWORD },
  "/api/auth/sign-in/email": { email: "table-1@example.test", password: PASSWORD },
  "/api/auth/sign-in/magic-link": { email: "table-1@example.test" },
  "/api/auth/social/start": { provider: "google" },
  "/api/auth/sso/discover": { email: "table-1@example.test" },
  "/api/auth/sso/start": { email: "table-1@example.test" },
  "/api/auth/social/link": { provider: "google" },
  "/api/auth/social/unlink": { accountId: "00000000-0000-7000-8000-000000000001" },
  "/api/auth/magic-link/confirm": { token: "token-sample-1" },
  "/api/auth/sign-out": {},
  "/api/auth/email-change": { newEmail: "table-2@example.test" },
  "/api/auth/email-change/confirm": { token: "token-sample-1" },
  "/api/auth/admin-link": { token: "token-sample-1" },
  "/api/auth/device/lookup": { user_code: "BCDF-GHJK" },
  "/api/auth/device/approve": {
    user_code: "BCDF-GHJK",
    workspace_ids: ["00000000-0000-7000-8000-000000000001"],
  },
  "/api/auth/device/deny": { user_code: "BCDF-GHJK" },
  "/api/auth/send-verification-email": { email: "table-1@example.test" },
  "/api/auth/verify-email": { token: "token-sample-1" },
  "/api/auth/sessions/revoke": { id: "00000000-0000-7000-8000-000000000001" },
  "/api/auth/sessions/revoke-others": {},
  "/api/auth/profile": { name: "Test" },
  "/api/auth/verify-password": { password: PASSWORD },
  "/api/auth/change-password": { currentPassword: PASSWORD, newPassword: "another-password-5678" },
  "/api/auth/request-password-reset": { email: "table-1@example.test" },
  "/api/auth/invite/peek": { kind: "workspace", token: "s".repeat(43) },
  "/api/auth/invite/join": {
    kind: "workspace",
    token: "s".repeat(43),
    name: "Test",
    password: "another-password-5678",
  },
  "/api/auth/choose-password": { token: "token-sample-1", newPassword: "another-password-5678" },
  "/api/auth/reset-password": { token: "token-sample-1", newPassword: "another-password-5678" },
  "/api/auth/two-factor/enable": { password: PASSWORD },
  "/api/auth/two-factor/disable": { password: PASSWORD },
  "/api/auth/two-factor/get-totp-uri": { password: PASSWORD },
  "/api/auth/two-factor/generate-backup-codes": { password: PASSWORD },
  "/api/auth/two-factor/verify-totp": { code: "123456" },
  "/api/auth/two-factor/verify-backup-code": { code: "backup-sample-1" },
  "/api/auth/oauth2/consent": {
    accept: true,
    oauth_query: "client_id=sample-client-1",
    workspace_ids: ["00000000-0000-7000-8000-000000000001"],
  },
};
export const SECRET = "session-secret-for-tests-0123456789abcdef";
export const PEPPER = "auth-pepper-for-tests-0123456789abcdef";

export const keys = new EnvKeyProvider({
  SHOUTORY_ACTIVE_KEY_ID: "k1",
  SHOUTORY_KEK_K1: Buffer.alloc(32, 1).toString("base64"),
});

export const WEB = {
  "sec-fetch-site": "same-origin",
  "x-shoutory-client": "web",
  origin: ORIGIN,
  "content-type": "application/json",
};

// Each call gets its own peer address unless a test pins one, so the per-IP buckets never couple two tests.
let nextHost = 1;
export const freshPeer = (): string => `192.0.2.${(nextHost++ % 250) + 1}`;
const remote = (address: string) => ({ incoming: { socket: { remoteAddress: address } } });

type AdminClient = Parameters<Parameters<typeof withAdminClient>[2]>[0];

export interface Mail {
  readonly recipient: string;
  readonly template: string;
  readonly locale: string;
  readonly link: string;
}

export interface Fixture {
  readonly db: TestDatabase;
  readonly logged: string[];
  /** The live-update hub of the app; absent unless the fixture was started with `events`. */
  readonly hub: EventHub | undefined;
  /** Builds an app whose library runs on the given pool URL (a dead URL simulates its database failing). */
  appOn(authUrl: string | undefined, over?: FixtureOptions): ReturnType<typeof createApp>;
  /** A second app on the same database, as an instance with no mail server runs it. */
  appNoMail(): ReturnType<typeof createApp>;
  readonly app: ReturnType<typeof createApp>;
  readonly auth: AuthService;
  request(
    path: string,
    init?: {
      method?: string;
      body?: unknown;
      headers?: Record<string, string>;
      peer?: string;
      signal?: AbortSignal;
      /** Sends no automatic Idempotency-Key on a write that takes one. */
      keyless?: boolean;
    },
    app?: ReturnType<typeof createApp>,
  ): Promise<Response>;
  /** The link mails queued for an address, opened; a mail with no link is not among them. */
  mails(recipient: string): Promise<Mail[]>;
  /** Every mail queued for an address, link or not: the count a check that nothing was mailed has to use. */
  mailCount(recipient: string): Promise<number>;
  admin<T>(run: (client: AdminClient) => Promise<T>): Promise<T>;
  signedIn(email: string, peer?: string): Promise<string>;
  readonly hibp: HibpFake;
  readonly social: SocialFake;
  enrolled(email: string): Promise<Enrolled>;
  /** Signs in a user with a second factor and returns the jar that holds only the challenge cookie. */
  challenged(email: string): Promise<{ jar: Jar; answer: Response }>;
  sessionCount(email: string): Promise<number>;
  close(): Promise<void>;
}

export interface Enrolled {
  readonly email: string;
  readonly jar: Jar;
  readonly secret: string;
  readonly backupCodes: string[];
  readonly enableAnswer: Response;
}

export interface HibpFake {
  readonly breached: Set<string>;
  readonly urls: string[];
  down: boolean;
  /** When set, the whole answer body, whatever the range asked for. */
  body: string | undefined;
  /** Runs once, inside the next breach check: what happens elsewhere while a password is being screened. */
  during: (() => Promise<unknown>) | undefined;
  readonly fetch: (request: EgressRequest) => Promise<EgressResponse>;
}

export function createHibpFake(): HibpFake {
  const fake: HibpFake = {
    breached: new Set(),
    urls: [],
    down: false,
    body: undefined,
    during: undefined,
    fetch: async ({ url }) => {
      fake.urls.push(url);
      const meanwhile = fake.during;
      fake.during = undefined;
      await meanwhile?.();
      if (fake.down) throw new EgressError({ class: "connect", host: new URL(url).hostname });
      const answer = (text: string): EgressResponse => ({
        status: 200,
        headers: {},
        body: new TextEncoder().encode(text),
        url,
      });
      if (fake.body !== undefined) return answer(fake.body);
      const prefix = new URL(url).pathname.split("/").pop() ?? "";
      const lines = [...fake.breached]
        .map((password) => createHash("sha1").update(password.normalize("NFKC")).digest("hex").toUpperCase())
        .filter((hash) => hash.startsWith(prefix.toUpperCase()))
        .map((hash) => `${hash.slice(5)}:3`);
      return answer([...lines, "0000000000000000000000000000000000A:0"].join("\r\n"));
    },
  };
  return fake;
}

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function base32Decode(text: string): Buffer {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of text.replace(/=+$/, "").toUpperCase()) {
    value = (value << 5) | BASE32.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function totpAt(secret: string, steps = 0): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + steps));
  const hash = createHmac("sha1", base32Decode(secret)).update(counter).digest();
  const offset = (hash[19] ?? 0) & 15;
  const number =
    (((hash[offset] ?? 0) & 127) << 24) |
    ((hash[offset + 1] ?? 0) << 16) |
    ((hash[offset + 2] ?? 0) << 8) |
    (hash[offset + 3] ?? 0);
  return String(number % 1_000_000).padStart(6, "0");
}

/** The cookies a browser would hold: a Set-Cookie with an empty value or a zero Max-Age removes the cookie. */
export class Jar {
  private readonly cookies = new Map<string, string>();
  constructor(header = "") {
    for (const pair of header.split(";")) {
      const [name = "", ...value] = pair.trim().split("=");
      if (name && value.join("=")) this.cookies.set(name, value.join("="));
    }
  }
  add(response: Response): this {
    for (const line of response.headers.getSetCookie()) {
      const [pair = "", ...attributes] = line.split(";");
      const [name = "", ...value] = pair.split("=");
      const gone = value.join("=") === "" || attributes.some((a) => /^\s*max-age=0\s*$/i.test(a));
      if (gone) this.cookies.delete(name);
      else this.cookies.set(name, value.join("="));
    }
    return this;
  }
  get header(): Record<string, string> {
    return { cookie: [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ") };
  }
}

export const cookieOf = (response: Response): string =>
  response.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");

export function tokenOf(mail: Mail | undefined): string {
  if (!mail) throw new Error("no mail was queued");
  return new URL(mail.link).hash.replace(/^#token=/, "");
}

type RequestInitLike = Parameters<Fixture["request"]>[1];

// A web write that the server runs once per key carries one, as the web client does; a test of the public API names
// `keyless` and sends its own keys, or none.
const KEYED_WRITES =
  /\/workspaces\/[^/]+\/(posts|media(\/import|\/[^/]+\/complete)?|webhook-endpoints(\/[^/]+(\/rotate-secret)?)?)$/;
const keyOf = (path: string, init: NonNullable<RequestInitLike>): Record<string, string> =>
  !init.keyless &&
  !Object.keys(init.headers ?? {}).some((name) => name.toLowerCase() === "idempotency-key") &&
  ["POST", "PATCH", "DELETE"].includes(init.method ?? (init.body === undefined ? "GET" : "POST")) &&
  KEYED_WRITES.test(path.split("?")[0] ?? path)
    ? { "Idempotency-Key": `test-${randomUUID()}` }
    : {};

const send = (app: ReturnType<typeof createApp>, path: string, init: RequestInitLike = {}, origin = ORIGIN) =>
  Promise.resolve(
    app.request(
      path,
      {
        method: init.method ?? (init.body === undefined ? "GET" : "POST"),
        headers: { ...WEB, origin, ...keyOf(path, init), ...init.headers },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        ...(init.signal === undefined ? {} : { signal: init.signal }),
      },
      remote(init.peer ?? freshPeer()),
    ),
  );

interface OutboxRow {
  id: string;
  workspace_id: string | null;
  template: string;
  locale: string;
  link_format_version: number;
  link_key_id: string;
  link_iv: Buffer;
  link_ciphertext: Buffer;
  link_auth_tag: Buffer;
  link_wrap_iv: Buffer;
  link_wrap_tag: Buffer;
  link_wrapped_dek: Buffer;
  link_generation: number;
}

function openedMail(recipient: string, row: OutboxRow): Mail {
  const stored: StoredSecret = {
    formatVersion: row.link_format_version,
    keyId: row.link_key_id,
    iv: row.link_iv,
    ciphertext: row.link_ciphertext,
    tag: row.link_auth_tag,
    wrapIv: row.link_wrap_iv,
    wrapTag: row.link_wrap_tag,
    wrappedDek: row.link_wrapped_dek,
  };
  const aad = emailLinkAad(row.id, row.workspace_id, row.link_generation);
  return { recipient, template: row.template, locale: row.locale, link: open(stored, aad, keys).expose() };
}

async function verifiedSession(
  { request, mails }: Pick<Fixture, "request" | "mails">,
  email: string,
  peer: string,
): Promise<string> {
  await request("/api/auth/sign-up/email", { body: { name: "Test", email, password: PASSWORD }, peer });
  const [mail] = await mails(email);
  await request("/api/auth/verify-email", { body: { token: tokenOf(mail) }, peer });
  const answer = await request("/api/auth/sign-in/email", { body: { email, password: PASSWORD }, peer });
  return cookieOf(answer);
}

/** The state a person leaves by choosing a language on the profile page; with `false` they never chose. */
export const chooseArabic = (fx: Pick<Fixture, "admin">, email: string, chosen = true) =>
  fx.admin((client) =>
    client.query(
      `UPDATE app.user_profiles AS p SET locale = 'ar', locale_chosen = $2
         FROM auth."user" AS u WHERE u.id = p.user_id AND u.email = $1`,
      [email, chosen],
    ),
  );

/** A signed-in account on an instance whose sign-up is closed: the switch is on for this one sign-up only. */
export async function signedInWhileOpen(fx: Fixture, email: string): Promise<string> {
  const opened = await fx.admin((client) =>
    client.query(
      `INSERT INTO app.instance_settings (key, value) VALUES ('signup_enabled', 'true'::jsonb)
         ON CONFLICT DO NOTHING`,
    ),
  );
  const cookie = await fx.signedIn(email);
  if (opened.rowCount === 1) {
    await fx.admin((client) =>
      client.query("DELETE FROM app.instance_settings WHERE key = 'signup_enabled'"),
    );
  }
  return cookie;
}

export interface FixtureOptions {
  /** The server's own address, for a test that serves the app on a port; absent, `ORIGIN`. */
  readonly publicOrigin?: string;
  readonly pepper?: SealedSecret;
  /** What signed cookies and second factors hang on; absent, `SECRET`. */
  readonly sessionSecret?: string;
  /** The key ring of the app's routes, sign-in apart; absent, `keys`. */
  readonly keys?: KeyProvider;
  readonly secrets?: readonly string[];
  /** Sign-up is open to anyone unless a test says `false`. */
  readonly signupOpen?: boolean;
  /** Mail is set up unless a test says `false`. */
  readonly mailConfigured?: boolean;
  /** The instance has an admin nobody signs in as unless a test says `false`: without one sign-up is closed. */
  readonly admin?: boolean;
  readonly now?: () => number;
  /** The fetch a company sign-in reaches its provider with (the simulator's); absent, none is configured. */
  readonly ssoFetch?: typeof fetch;
  /** The egress fetch a client metadata document is read with; absent, no document can be fetched. */
  readonly clientMetadataFetch?: (request: EgressRequest) => Promise<EgressResponse>;
  /** The TXT lookup the company sign-in domain check and the sender check use; absent, they cannot check. */
  readonly ssoResolveTxt?: (name: string) => Promise<string[]>;
  /** The instance's sender and DKIM selector the sender check reads; absent, none is configured. */
  readonly mail?: AppOptions["mail"];
  /** The storage driver of the app; absent, the app has no storage routes. */
  readonly storage?: StorageDriver;
  /** The public keys audit heads are verified against. */
  readonly auditKeys?: AuditKeys | undefined;
  /** Lets a client past the comment limit; absent, the app refuses past it. */
  readonly commentChallenge?: AppOptions["commentChallenge"];
  /** The upload-URL signer of the app; absent, the app has no register or complete routes. */
  readonly presigner?: AppOptions["presigner"];
  /** The server side of S3 multipart uploads; absent, a file above 64 MiB is refused. */
  readonly multipart?: AppOptions["multipart"];
  /** The egress fetch of the import of media by URL; absent, the app has no import route. */
  readonly mediaImportFetch?: AppOptions["mediaImportFetch"];
  /** The egress fetch the feed routes read a feed URL with at save time; absent, the app has no feed routes. */
  readonly feedFetch?: AppOptions["feedFetch"];
  /** The egress fetch the link shortener is called with; absent, the app has no shortener routes. */
  readonly shortenerFetch?: AppOptions["shortenerFetch"];
  /** What AI calls leave through; absent, the app has no AI routes. */
  readonly ai?: AppOptions["ai"];
  /** Whether an organization may add a server; absent, every one may. */
  readonly aiHosts?: AppOptions["aiHosts"];
  /** The egress fetch of the team-chat targets, bound to the host of each kind; absent, the app has no target routes. */
  readonly targetFetch?: (kind: string) => (request: EgressRequest) => Promise<EgressResponse>;
  /** The egress of the webhook endpoints: the one client and the save-time lookup; absent, the app has no webhook routes. */
  readonly webhooks?: AppOptions["webhooks"];
  /** The most bytes one workspace may store; absent, no cap. */
  readonly mediaWorkspaceMaxBytes?: number;
  /** How long a tool call of the MCP server may take; absent, the server's own. */
  readonly mcpDeadlineMs?: number;
  /** The folder the profile picture decoder works in; absent, the app has no profile picture routes. */
  readonly scratchDir?: string;
  /** Routes a test registers over the framework, in the test app only. */
  readonly routes?: AppOptions["routes"];
  /** The origin policy of the app; absent, only the public origin is allowed. */
  readonly originPolicy?: AppOptions["originPolicy"];
  /** Proxies whose forwarded address is believed; absent, none is. */
  readonly trustedProxies?: readonly string[];
  /** Where the app counts the requests it answers; absent, none is counted. */
  readonly requests?: AppOptions["requests"];
  /** The limiter of the public API in place of the one on the sign-in pool, for an outage of its own. */
  readonly limiter?: RateLimiter;
  /** The plan limits of the app; absent, the app answers the core self-host value. */
  readonly entitlements?: Entitlements;
  /** The providers and egress client of the channel check; absent, the app has no check route. */
  readonly channels?: AppOptions["channels"];
  /** The bearer of `/statusz`; absent, it answers as if it were not there. */
  readonly statusToken?: string;
  /** As the shipped compose file runs the app. */
  readonly compose?: boolean;
  /** The live-update stream: how often a stream is re-checked and the outbox read again, in ms. Absent, 15 s and 5 s. */
  readonly events?: {
    readonly tickMs?: number;
    readonly safetyReadMs?: number;
    readonly lagLogMs?: number;
    readonly writeTimeoutMs?: number;
  };
}

const mailsOf =
  (admin: Fixture["admin"]): Fixture["mails"] =>
  (recipient) =>
    admin(async (client) => {
      const found = await client.query(
        "SELECT * FROM app.email_outbox WHERE recipient = $1 AND link_ciphertext IS NOT NULL ORDER BY created_at DESC",
        [recipient],
      );
      return found.rows.map((row) => openedMail(recipient, row));
    });

const mailCountOf =
  (admin: Fixture["admin"]): Fixture["mailCount"] =>
  (recipient) =>
    admin(async (client) =>
      Number(
        (await client.query("SELECT count(*) FROM app.email_outbox WHERE recipient = $1", [recipient]))
          .rows[0].count,
      ),
    );

function accountHelpers({
  request,
  admin,
  signedIn,
}: Pick<Fixture, "request" | "admin" | "signedIn">): Pick<
  Fixture,
  "enrolled" | "challenged" | "sessionCount"
> {
  return {
    sessionCount: (email) =>
      admin(async (client) =>
        Number(
          (
            await client.query(
              'SELECT count(*) FROM auth.session s JOIN auth."user" u ON u.id = s.user_id WHERE u.email = $1',
              [email],
            )
          ).rows[0].count,
        ),
      ),
    enrolled: async (email) => {
      const jar = new Jar(await signedIn(email));
      const enableAnswer = await request("/api/auth/two-factor/enable", {
        body: { password: PASSWORD },
        headers: jar.header,
      });
      const body = (await enableAnswer.clone().json()) as { totpURI: string; backupCodes: string[] };
      const secret = new URL(body.totpURI).searchParams.get("secret") ?? "";
      const verified = await request("/api/auth/two-factor/verify-totp", {
        body: { code: totpAt(secret) },
        headers: jar.header,
      });
      jar.add(verified);
      return { email, jar, secret, backupCodes: body.backupCodes, enableAnswer };
    },
    challenged: async (email) => {
      const answer = await request("/api/auth/sign-in/email", { body: { email, password: PASSWORD } });
      return { jar: new Jar().add(answer), answer };
    },
  };
}

// Sign-up opens only on an instance that has its admin, so a test of sign-up starts with both.
async function seedInstance(database: string, options: FixtureOptions): Promise<void> {
  await withAdminClient(env, database, async (client) => {
    if (options.signupOpen !== false) {
      await client.query(
        "INSERT INTO app.instance_settings (key, value) VALUES ('signup_enabled', 'true'::jsonb)",
      );
    }
    if (options.admin !== false) await plantAbsentAdmin(client);
  });
}

interface Parts {
  readonly logger: ReturnType<typeof createLogger>;
  readonly hibp: HibpFake;
  readonly social: SocialFake;
  readonly authPool: ReturnType<TestDatabase["pool"]>;
  readonly appPool: ReturnType<TestDatabase["pool"]>;
  readonly options: FixtureOptions;
  readonly hub: EventHub | undefined;
}

const originOf = (options: FixtureOptions): string => options.publicOrigin ?? ORIGIN;

// The egress clients a test hands the app: the link shortener's, and the team-chat targets' one bound for each kind;
// and the instance's mail settings; and the routes a test registers in its own app.
function egressOptions(options: FixtureOptions) {
  return {
    ...(options.routes ? { routes: options.routes } : {}),
    ...(options.shortenerFetch ? { shortenerFetch: options.shortenerFetch } : {}),
    ...(options.targetFetch ? { targetFetch: options.targetFetch } : {}),
    ...(options.webhooks ? { webhooks: options.webhooks } : {}),
    ...(options.ai ? { ai: options.ai } : {}),
    ...(options.aiHosts ? { aiHosts: options.aiHosts } : {}),
    ...(options.mail ? { mail: options.mail } : {}),
    ...(options.originPolicy ? { originPolicy: options.originPolicy } : {}),
    ...(options.requests ? { requests: options.requests } : {}),
  };
}

// What the company sign-in and the sender check reach out with.
function ssoOptions(options: FixtureOptions) {
  return {
    ...(options.ssoFetch ? { ssoFetch: options.ssoFetch } : {}),
    ...(options.ssoResolveTxt ? { ssoResolveTxt: options.ssoResolveTxt } : {}),
    ...(options.clientMetadataFetch ? { clientMetadataFetch: options.clientMetadataFetch } : {}),
  };
}

// The sizes and times a test may make small, to reach a bound quickly.
const boundOptions = (options: FixtureOptions) => ({
  ...(options.mediaWorkspaceMaxBytes ? { mediaWorkspaceMaxBytes: options.mediaWorkspaceMaxBytes } : {}),
  ...(options.scratchDir ? { scratchDir: options.scratchDir } : {}),
  ...(options.mcpDeadlineMs ? { mcpDeadlineMs: options.mcpDeadlineMs } : {}),
  ...(options.statusToken ? { statusToken: new SealedSecret(options.statusToken) } : {}),
  ...(options.compose ? { compose: true } : {}),
});

const secretsOf = (options: FixtureOptions) => ({
  secret: options.sessionSecret ?? SECRET,
  pepper: options.pepper ?? new SealedSecret(PEPPER),
});

function buildOn(
  { logger, hibp, social, authPool, appPool, options, hub }: Parts,
  libraryPool: Parts["authPool"],
) {
  // The same clock serves the app's caches and the session cap; absent, both read the system clock.
  const clock = options.now ? { now: options.now } : {};
  const auth = createAuth({
    ...clock,
    ...(options.mailConfigured === undefined ? {} : { mailConfigured: options.mailConfigured }),
    publicOrigin: originOf(options),
    ...secretsOf(options),
    keys,
    db: createAuthDb(libraryPool),
    pool: authPool,
    appPool,
    fetch: hibp.fetch,
    githubFetch: social.githubFetch,
    ...ssoOptions(options),
    logger,
  });
  const storage = options.storage ? { storage: options.storage } : {};
  const challenge = options.commentChallenge ? { commentChallenge: options.commentChallenge } : {};
  const signer = options.presigner ? { presigner: options.presigner } : {};
  const parts = options.multipart ? { multipart: options.multipart } : {};
  const imports = options.mediaImportFetch ? { mediaImportFetch: options.mediaImportFetch } : {};
  const feeds = options.feedFetch ? { feedFetch: options.feedFetch } : {};
  const shorteners = egressOptions(options);
  const limits = options.entitlements ? { entitlements: options.entitlements } : {};
  const channels = options.channels ? { channels: options.channels } : {};
  const app = createApp({
    publicOrigin: originOf(options),
    trustedProxies: options.trustedProxies ?? [],
    pool: appPool,
    keys: options.keys ?? keys,
    logger,
    auth: options.limiter ? { ...auth, limiter: options.limiter } : auth,
    ...clock,
    ...(hub ? { events: hub } : {}),
    ...storage,
    ...challenge,
    ...signer,
    ...parts,
    ...imports,
    ...feeds,
    ...shorteners,
    ...limits,
    ...channels,
    ...boundOptions(options),
    auditKeys: options.auditKeys,
  });
  return { app, auth };
}

type Make = (libraryUrl: string | undefined, over?: FixtureOptions) => ReturnType<typeof buildOn>;

const otherAppsOf = (make: Make, options: FixtureOptions): Pick<Fixture, "appOn" | "appNoMail"> => ({
  appOn: (libraryUrl, over) => make(libraryUrl, { ...options, ...over }).app,
  appNoMail: () => make(undefined, { ...options, mailConfigured: false }).app,
});

export async function startFixture(options: FixtureOptions = {}): Promise<Fixture> {
  const db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await seedInstance(db.name, options);
  const logged: string[] = [];
  const logger = createLogger({
    secrets: [SECRET, PEPPER, ...(options.secrets ?? [])],
    stream: { write: (line) => void logged.push(line) },
  });
  const authPool = db.pool("auth");
  const appPool = db.pool("app");
  const [hibp, social] = [createHibpFake(), new SocialFake()];
  const hub = options.events
    ? createEventHub({
        pool: appPool,
        listenUrl: db.url("app"),
        logger,
        now: options.now ?? Date.now,
        ...options.events,
      })
    : undefined;
  // The clone's own pools are closed by `db.drop()`; only the pools made here for an outage are ended here.
  const extraPools: (typeof authPool)[] = [];
  // A library URL replaces only the library's database: the throttle, the mail queue and the owner claim keep the
  // live pool, so a request still reaches the library before its database fails.
  const make = (libraryUrl: string | undefined, over: FixtureOptions = options) => {
    const libraryPool = libraryUrl ? createAppPool(libraryUrl, () => undefined) : authPool;
    if (libraryUrl) extraPools.push(libraryPool);
    return buildOn({ logger, hibp, social, authPool, appPool, options: over, hub }, libraryPool);
  };
  const { app, auth } = make(undefined);
  const request: Fixture["request"] = (path, init, on = app) => send(on, path, init, options.publicOrigin);
  const admin: Fixture["admin"] = (run) => withAdminClient(env, db.name, run);
  const mails = mailsOf(admin);
  const signedIn: Fixture["signedIn"] = (email, peer = freshPeer()) =>
    verifiedSession({ request, mails }, email, peer);
  return {
    db,
    logged,
    hub,
    app,
    auth,
    ...otherAppsOf(make, options),
    request,
    mails,
    mailCount: mailCountOf(admin),
    admin,
    signedIn,
    hibp,
    social,
    ...accountHelpers({ request, admin, signedIn }),
    close: async () => {
      await hub?.close();
      await Promise.all(extraPools.map((pool) => pool.end()));
      await db.drop();
    },
  };
}
