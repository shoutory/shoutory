import { isIP } from "node:net";
import { posix, win32 } from "node:path";
import { z } from "zod";
import { AuditKeyError, type AuditKeys, parseAuditKeys } from "../audit/signing.js";
import { SealedSecret } from "../crypto/envelope.js";
import { EnvKeyProvider, KeyError, type KeyProvider } from "../crypto/keys.js";
import { isMetadataOrLinkLocal } from "../net/address.js";

export type Env = Readonly<Record<string, string | undefined>>;

export class ConfigError extends Error {
  constructor(
    readonly variable: string,
    message: string,
  ) {
    super(message);
    this.name = "ConfigError";
  }
}

const ROLES = ["owner", "app", "worker", "auth", "readonly"] as const;
type Role = (typeof ROLES)[number];
const SECRET_FLOOR_BYTES = 32;

// Example values the README and the compose notes show; each is format-valid, so only this list can refuse it.
const KNOWN_DEFAULTS: ReadonlySet<string> = new Set([
  "c2hvdXRvcnktZXhhbXBsZS1rZWstMDEyMzQ1Njc4OSE=",
  "example-pepper-do-not-use-in-production-0001",
  "example-session-secret-do-not-use-in-production-0001",
  ...ROLES.map((role) => `${role}-dev-password`),
]);

const notDefault = (value: string) => !KNOWN_DEFAULTS.has(value);
const isUrl = (protocols: string[]) => (value: string) =>
  URL.canParse(value) && protocols.includes(new URL(value).protocol);
const isPostgresUrl = isUrl(["postgres:", "postgresql:"]);

function passwordOf(url: string): string | null {
  try {
    return decodeURIComponent(new URL(url).password);
  } catch (error) {
    if (error instanceof URIError) return null;
    throw error;
  }
}

const required = { error: "is required" };
const text = z.string(required).min(1, "must not be empty");
const strong = (what: string) =>
  text
    .refine(
      (v) => Buffer.byteLength(v) >= SECRET_FLOOR_BYTES,
      `${what} must be at least ${SECRET_FLOOR_BYTES} bytes`,
    )
    .refine(notDefault, "is a known example value");
const databaseUrl = text
  .refine(isPostgresUrl, "must be a postgres:// URL")
  .refine((v) => !isPostgresUrl(v) || passwordOf(v) !== null, "has a malformed percent-encoded password")
  .refine((v) => !isPostgresUrl(v) || notDefault(passwordOf(v) ?? ""), "carries a known example password");

const roleVariable = (prefix: string, role: Role) => `${prefix}${role.toUpperCase()}`;

const schema = z.object({
  SHOUTORY_HMAC_PEPPER: strong("the pepper"),
  SHOUTORY_SESSION_SECRET: strong("the session secret"),
  SHOUTORY_SMTP_URL: text.refine(isUrl(["smtp:", "smtps:"]), "must be an smtp:// or smtps:// URL").optional(),
  // Unset: the instance has no status address.
  SHOUTORY_STATUS_TOKEN: strong("the status token").optional(),
});

// An instance may run with no mail server; one with half of the two settings is a mistake.
function assertMailPair(url: string | undefined, from: string | undefined): void {
  if ((url === undefined) === (from === undefined)) return;
  const missing = url === undefined ? "SHOUTORY_SMTP_URL" : "SHOUTORY_MAIL_FROM";
  throw new ConfigError(missing, `${missing} is required when the other mail setting is set`);
}

const URL_ROLES: Readonly<Record<"api" | "worker" | "all", readonly Role[]>> = {
  api: ["app", "auth"],
  worker: ["worker"],
  all: ["app", "auth", "worker"],
};

// Covers every database URL and password name, not only the ones this process needs: an operator may still set them.
export const SECRET_VARIABLES: readonly string[] = [
  ...Object.keys(schema.shape),
  "SHOUTORY_AUDIT_SIGNING_KEY",
  ...ROLES.map((r) => roleVariable("SHOUTORY_DATABASE_PASSWORD_", r)),
  ...ROLES.map((r) => roleVariable("SHOUTORY_DATABASE_URL_", r)),
];

const MAX_PORT = 65535;
const isOrigin = (value: string) => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  const plain = !url.username && !url.password && !url.search && !url.hash && url.pathname === "/";
  return plain && ["http:", "https:"].includes(url.protocol);
};
const isCidr = (value: string) => {
  const [address, prefix, ...rest] = value.split("/");
  const family = isIP(address ?? "");
  const limit = family === 4 ? 32 : 128;
  return rest.length === 0 && family > 0 && /^[0-9]{1,3}$/.test(prefix ?? "") && Number(prefix) <= limit;
};
const isSender = (value: string) => {
  const found = /^(?:[^<>"\r\n]*<([^<>\s]+)>|([^<>\s"]+))$/.exec(value.trim());
  return z.email().safeParse(found?.[1] ?? found?.[2]).success;
};
const sender = z.string().refine(isSender, "must be an address or Name <address>");
const cidrList = z
  .string()
  .default("")
  .transform((value) =>
    value
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean),
  )
  .pipe(z.array(z.string().refine(isCidr, "must be a comma-separated list of CIDR ranges")));

const egressCidrs = cidrList.refine(
  (list) => list.every((entry) => !isMetadataOrLinkLocal(entry.split("/")[0] ?? "")),
  "must not list a metadata or link-local range",
);

const isExactOrigin = (value: string) =>
  URL.canParse(value) && /^https?:/.test(value) && new URL(value).origin === value;
const originList = z
  .string()
  .default("")
  .transform((value) =>
    value
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean),
  )
  .pipe(
    z.array(
      z.string().refine(isExactOrigin, "must be a comma-separated list of exact http or https origins"),
    ),
  );

const RELEASE_CHANNELS = ["stable", "beta", "nightly"] as const;

const portOf = (unset: string) =>
  z
    .string()
    .regex(/^[0-9]{1,5}$/, "must be a port from 1 to 65535")
    .default(unset)
    .transform(Number)
    .pipe(
      z.number().min(1, "must be a port from 1 to 65535").max(MAX_PORT, "must be a port from 1 to 65535"),
    );

// The origin has no default: a default would let CSRF accept a wrong origin.
const httpSchema = z
  .object({
    SHOUTORY_ROLE: z.enum(["api", "worker", "all"]).default("all"),
    SHOUTORY_PUBLIC_ORIGIN: z
      .string()
      .refine(isOrigin, "must be an http or https origin with no path, query or userinfo")
      .optional(),
    SHOUTORY_PORT: portOf("3000"),
    // Where a process with the worker role alone answers /healthz and /readyz.
    SHOUTORY_WORKER_HEALTH_PORT: portOf("3001"),
    SHOUTORY_TRUSTED_PROXIES: cidrList,
    SHOUTORY_EGRESS_ALLOW_CIDRS: egressCidrs,
    SHOUTORY_AI_LOCAL_SERVERS: originList,
    SHOUTORY_WEB_ROOT: z
      .string()
      .refine((value) => isAbsolutePath(value), "must be an absolute path")
      .optional(),
    SHOUTORY_HOST: z
      .string()
      .refine((value) => isIP(value) > 0, "must be an IPv4 or IPv6 address")
      .optional(),
    // Transactional and marketing mail travel on separate senders; there is no default sender address.
    SHOUTORY_MAIL_FROM: sender.optional(),
    SHOUTORY_MAIL_MARKETING_FROM: sender.optional(),
    SHOUTORY_MAIL_DKIM_SELECTOR: z
      .string()
      .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/, "must be a DNS label")
      .optional(),
    // What this copy is called where the copies are listed; the host's name where unset.
    SHOUTORY_INSTANCE_NAME: z.string().max(256).optional(),
    // The shipped compose file sets it: only there are the lines the Monitoring page gives to copy true.
    SHOUTORY_COMPOSE: z.string().optional(),
    // Build metadata the image sets per tag, not a feature switch.
    SHOUTORY_RELEASE_CHANNEL: z.enum(RELEASE_CHANNELS).default("stable"),
  })
  .superRefine((value, ctx) => {
    if (value.SHOUTORY_ROLE !== "worker" && value.SHOUTORY_PUBLIC_ORIGIN === undefined) {
      ctx.addIssue({ code: "custom", path: ["SHOUTORY_PUBLIC_ORIGIN"], message: "is required" });
    }
  });

export type ServerRole = z.infer<typeof httpSchema>["SHOUTORY_ROLE"];

// A relative data directory would follow the working directory, so it is refused at start-up.
const isAbsolutePath = (value: string) => posix.isAbsolute(value) || win32.isAbsolute(value);
const driverSchema = z.object({ SHOUTORY_STORAGE_DRIVER: z.enum(["fs", "s3"]).default("fs") });
const folder = z.string().refine(isAbsolutePath, "must be an absolute path");
const fsSchema = z.object({
  SHOUTORY_DATA_DIR: folder.default("/data"),
  // A folder of its own: restoring a backup of the data folder must not take the restore ledger back with it.
  SHOUTORY_LEDGER_DIR: folder.default("/ledger"),
});

// No userinfo: a secret never rides in a URL.
const isS3Endpoint = (value: string) => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  const plain = ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
  return plain && !isMetadataOrLinkLocal(url.hostname);
};
const S3_ENDPOINT_RULE =
  "must be an http or https URL with no userinfo and no metadata or link-local address";
const s3Schema = z.object({
  SHOUTORY_S3_ENDPOINT: text.refine(isS3Endpoint, S3_ENDPOINT_RULE),
  // The address browsers reach the S3 server at, where it differs from the one the server uses; presigned URLs carry it.
  SHOUTORY_S3_PUBLIC_ENDPOINT: text.refine(isS3Endpoint, S3_ENDPOINT_RULE).optional(),
  SHOUTORY_S3_REGION: text,
  SHOUTORY_S3_BUCKET: text,
  SHOUTORY_S3_FORCE_PATH_STYLE: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
  SHOUTORY_S3_ACCESS_KEY_ID: text,
  SHOUTORY_S3_SECRET_ACCESS_KEY: text,
});

export const STORAGE_SECRET_VARIABLES: readonly string[] = [
  "SHOUTORY_S3_ACCESS_KEY_ID",
  "SHOUTORY_S3_SECRET_ACCESS_KEY",
];

export type StorageConfig =
  | { driver: "fs"; dataDir: string; ledgerDir: string }
  | {
      driver: "s3";
      endpoint: string;
      publicEndpoint: string;
      region: string;
      bucket: string;
      forcePathStyle: boolean;
      accessKeyId: SealedSecret;
      secretAccessKey: SealedSecret;
    };

function parseWith<S extends z.ZodType>(schema: S, env: Env): z.output<S> {
  const parsed = schema.safeParse(env);
  if (!parsed.success) throw refusal(parsed.error);
  return parsed.data;
}

export function parseStorageEnv(env: Env): StorageConfig {
  const { SHOUTORY_STORAGE_DRIVER: driver } = parseWith(driverSchema, env);
  if (driver === "fs") {
    const fs = parseWith(fsSchema, env);
    return { driver, dataDir: fs.SHOUTORY_DATA_DIR, ledgerDir: fs.SHOUTORY_LEDGER_DIR };
  }
  const s3 = parseWith(s3Schema, env);
  return {
    driver,
    endpoint: s3.SHOUTORY_S3_ENDPOINT,
    publicEndpoint: s3.SHOUTORY_S3_PUBLIC_ENDPOINT ?? s3.SHOUTORY_S3_ENDPOINT,
    region: s3.SHOUTORY_S3_REGION,
    bucket: s3.SHOUTORY_S3_BUCKET,
    forcePathStyle: s3.SHOUTORY_S3_FORCE_PATH_STYLE,
    accessKeyId: new SealedSecret(s3.SHOUTORY_S3_ACCESS_KEY_ID),
    secretAccessKey: new SealedSecret(s3.SHOUTORY_S3_SECRET_ACCESS_KEY),
  };
}

// The scanner is the operator's own clamd, so its host is a setting and never a workspace field.
// A host made only of digits is refused: a connect reads it as one number (2852039166 is 169.254.169.254).
const isScannerHost = (value: string) =>
  /^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(value) &&
  !/^\d+$/.test(value) &&
  !isMetadataOrLinkLocal(value);
const scanSchema = z.object({
  SHOUTORY_MEDIA_SCAN: z.enum(["off", "warn"]).default("off"),
  SHOUTORY_CLAMAV_HOST: text
    .refine(isScannerHost, "must be a host name or address with no userinfo or path")
    .optional(),
  SHOUTORY_CLAMAV_PORT: z
    .string()
    .regex(/^\d{1,5}$/, "must be a port number")
    .transform(Number)
    .pipe(z.number().int().min(1).max(65_535))
    .default(3310),
});

export type MediaScanConfig = { mode: "off" } | { mode: "warn"; host: string; port: number };

export function parseMediaScanEnv(env: Env): MediaScanConfig {
  const scan = parseWith(scanSchema, env);
  if (scan.SHOUTORY_MEDIA_SCAN === "off") return { mode: "off" };
  if (scan.SHOUTORY_CLAMAV_HOST === undefined)
    throw new ConfigError(
      "SHOUTORY_CLAMAV_HOST",
      "SHOUTORY_CLAMAV_HOST is required with SHOUTORY_MEDIA_SCAN=warn",
    );
  return { mode: "warn", host: scan.SHOUTORY_CLAMAV_HOST, port: scan.SHOUTORY_CLAMAV_PORT };
}

const toolPath = z
  .string()
  .refine((value) => value === "" || isAbsolutePath(value), "must be an absolute path")
  .optional();
const videoToolsSchema = z.object({ SHOUTORY_FFPROBE_PATH: toolPath, SHOUTORY_FFMPEG_PATH: toolPath });

export interface VideoTools {
  readonly ffprobe: string;
  readonly ffmpeg: string;
}

// An empty value is unset, so an operator can turn video off over the image's own setting. One tool alone is refused:
// a video is never made ready without the copy ffmpeg writes.
export function parseVideoToolsEnv(env: Env): VideoTools | undefined {
  const data = parseWith(videoToolsSchema, env);
  const ffprobe = data.SHOUTORY_FFPROBE_PATH || undefined;
  const ffmpeg = data.SHOUTORY_FFMPEG_PATH || undefined;
  if (ffprobe === undefined && ffmpeg === undefined) return undefined;
  if (ffmpeg === undefined)
    throw new ConfigError(
      "SHOUTORY_FFMPEG_PATH",
      "SHOUTORY_FFMPEG_PATH is required with SHOUTORY_FFPROBE_PATH",
    );
  if (ffprobe === undefined)
    throw new ConfigError(
      "SHOUTORY_FFPROBE_PATH",
      "SHOUTORY_FFPROBE_PATH is required with SHOUTORY_FFMPEG_PATH",
    );
  return { ffprobe, ffmpeg };
}

// A disk folder for the copies the media worker reads, whatever the storage driver: the system temp folder may be
// held in memory.
const scratchSchema = z.object({
  SHOUTORY_SCRATCH_DIR: z
    .string()
    .refine(isAbsolutePath, "must be an absolute path")
    .default("/data/scratch"),
});

// The most bytes one workspace may store, so one workspace cannot fill the operator's disk; unset is no cap.
const workspaceCapSchema = z.object({
  SHOUTORY_MEDIA_WORKSPACE_MAX_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER)
    .optional(),
});

export interface Config {
  role: ServerRole;
  publicOrigin: string | undefined;
  port: number;
  host: string | undefined;
  trustedProxies: readonly string[];
  egressAllowCidrs: readonly string[];
  /** The exact origins of the operator's own model servers; only AI calls may use them. */
  aiLocalServers: readonly string[];
  webRoot: string | undefined;
  keys: KeyProvider;
  auditKeys: AuditKeys;
  hmacPepper: SealedSecret;
  /** Peppers changed away from: what was made with one is still recognised. */
  previousPeppers: readonly SealedSecret[];
  sessionSecret: SealedSecret;
  smtpUrl: SealedSecret | undefined;
  statusToken: SealedSecret | undefined;
  workerHealthPort: number;
  mailFrom: string | undefined;
  mailMarketingFrom: string | undefined;
  mailDkimSelector: string | undefined;
  releaseChannel: (typeof RELEASE_CHANNELS)[number];
  instanceName: string | undefined;
  /** The shipped compose file runs this server. */
  compose: boolean;
  storage: StorageConfig;
  mediaScan: MediaScanConfig;
  videoTools: VideoTools | undefined;
  scratchDir: string;
  mediaWorkspaceMaxBytes: number | undefined;
  databaseUrls: Readonly<Partial<Record<Role, SealedSecret>>>;
}

export function databaseUrlOf(config: Config, role: keyof Config["databaseUrls"]): SealedSecret {
  const url = config.databaseUrls[role];
  if (url === undefined) throw new ConfigError(roleVariable("SHOUTORY_DATABASE_URL_", role), "is not set");
  return url;
}

export function parseKeyRing(env: Env): KeyProvider {
  try {
    const keys = new EnvKeyProvider(env);
    for (const [variable, value] of Object.entries(env)) {
      if (variable.startsWith("SHOUTORY_KEK_") && value && !notDefault(value)) {
        throw new ConfigError(variable, `${variable} is a known example value`);
      }
    }
    return keys;
  } catch (error) {
    if (error instanceof KeyError)
      throw new ConfigError(error.variable ?? "SHOUTORY_ACTIVE_KEY_ID", error.message);
    throw error;
  }
}

function parseAuditKeysEnv(env: Env): AuditKeys {
  try {
    return parseAuditKeys(env);
  } catch (error) {
    if (error instanceof AuditKeyError) throw new ConfigError(error.variable, error.message);
    throw error;
  }
}

function refusal(error: z.ZodError): ConfigError {
  const issue = error.issues[0];
  const variable = String(issue?.path[0] ?? "environment");
  return new ConfigError(variable, `${variable} ${issue?.message ?? "is invalid"}`);
}

// The authentication library reads these variables itself (secret, base URL, trusted origins, telemetry) and would
// override our configuration.
function assertNoLibrarySwitches(env: Env): void {
  const found = Object.keys(env).find((name) => /^(BETTER_AUTH|AUTH)_/.test(name) && env[name] !== undefined);
  if (found)
    throw new ConfigError(
      found,
      `${found} is not accepted: authentication is configured through SHOUTORY_ variables only`,
    );
}

const previousSchema = z.object({
  SHOUTORY_HMAC_PEPPER_PREVIOUS: z
    .string()
    .default("")
    .transform((value) =>
      value
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean),
    )
    .pipe(z.array(strong("a previous pepper"))),
});

export function parsePreviousPeppers(env: Env): readonly SealedSecret[] {
  const found = parseWith(previousSchema, env).SHOUTORY_HMAC_PEPPER_PREVIOUS;
  return found.map((value) => new SealedSecret(value));
}

// One value in two places means one leak exposes both. The later variable in this order is named, never the value.
function assertDistinctSecrets(env: Env): void {
  const keks = Object.keys(env)
    .filter((name) => name.startsWith("SHOUTORY_KEK_"))
    .sort();
  const seen = new Map<string, string>();
  const own = ["SHOUTORY_HMAC_PEPPER", "SHOUTORY_SESSION_SECRET", "SHOUTORY_STATUS_TOKEN"];
  for (const name of [...own, ...keks]) {
    const value = env[name];
    if (!value) continue;
    const first = seen.get(value);
    if (first) throw new ConfigError(name, `${name} repeats the value of ${first}; every secret must differ`);
    seen.set(value, name);
  }
  for (const previous of parsePreviousPeppers(env)) {
    const name = "SHOUTORY_HMAC_PEPPER_PREVIOUS";
    const first = seen.get(previous.expose());
    if (first) throw new ConfigError(name, `${name} repeats the value of ${first}; every secret must differ`);
  }
}

export function parseEgressAllowCidrs(env: Env): readonly string[] {
  return parseWith(z.object({ SHOUTORY_EGRESS_ALLOW_CIDRS: egressCidrs }), env).SHOUTORY_EGRESS_ALLOW_CIDRS;
}

// A build that loads its key ring at start holds no key variable; one found beside the loader is a mistake.
export function assertNoKekVariables(env: Env): void {
  const found = Object.keys(env).find((name) => name.startsWith("SHOUTORY_KEK_") && env[name] !== undefined);
  if (found) throw new ConfigError(found, `${found} is not accepted when the key ring is loaded at start`);
}

export function parseEnv(env: Env): Config {
  return { ...parseEnvWithoutKeys(env), keys: parseKeyRing(env) };
}

export function parseEnvWithoutKeys(env: Env): Omit<Config, "keys"> {
  assertNoLibrarySwitches(env);
  const parsed = schema.safeParse(env);
  if (!parsed.success) throw refusal(parsed.error);
  const http = httpSchema.safeParse(env);
  if (!http.success) throw refusal(http.error);
  const urlNames = URL_ROLES[http.data.SHOUTORY_ROLE].map((r) => roleVariable("SHOUTORY_DATABASE_URL_", r));
  const urls = z.object(Object.fromEntries(urlNames.map((name) => [name, databaseUrl]))).safeParse(env);
  if (!urls.success) throw refusal(urls.error);
  assertDistinctSecrets(env);
  assertMailPair(parsed.data.SHOUTORY_SMTP_URL, http.data.SHOUTORY_MAIL_FROM);
  const value: Record<string, string | undefined> = { ...parsed.data, ...urls.data };
  const secret = (name: string) => new SealedSecret(value[name] as string);
  return {
    role: http.data.SHOUTORY_ROLE,
    publicOrigin: http.data.SHOUTORY_PUBLIC_ORIGIN && new URL(http.data.SHOUTORY_PUBLIC_ORIGIN).origin,
    port: http.data.SHOUTORY_PORT,
    host: http.data.SHOUTORY_HOST,
    trustedProxies: http.data.SHOUTORY_TRUSTED_PROXIES,
    egressAllowCidrs: http.data.SHOUTORY_EGRESS_ALLOW_CIDRS,
    aiLocalServers: http.data.SHOUTORY_AI_LOCAL_SERVERS,
    webRoot: http.data.SHOUTORY_WEB_ROOT,
    auditKeys: parseAuditKeysEnv(env),
    hmacPepper: secret("SHOUTORY_HMAC_PEPPER"),
    previousPeppers: parsePreviousPeppers(env),
    sessionSecret: secret("SHOUTORY_SESSION_SECRET"),
    smtpUrl: value.SHOUTORY_SMTP_URL === undefined ? undefined : secret("SHOUTORY_SMTP_URL"),
    statusToken: value.SHOUTORY_STATUS_TOKEN === undefined ? undefined : secret("SHOUTORY_STATUS_TOKEN"),
    workerHealthPort: http.data.SHOUTORY_WORKER_HEALTH_PORT,
    mailFrom: http.data.SHOUTORY_MAIL_FROM,
    mailMarketingFrom: http.data.SHOUTORY_MAIL_MARKETING_FROM,
    mailDkimSelector: http.data.SHOUTORY_MAIL_DKIM_SELECTOR,
    releaseChannel: http.data.SHOUTORY_RELEASE_CHANNEL,
    instanceName: http.data.SHOUTORY_INSTANCE_NAME,
    compose: http.data.SHOUTORY_COMPOSE === "1",
    storage: parseStorageEnv(env),
    mediaScan: parseMediaScanEnv(env),
    videoTools: parseVideoToolsEnv(env),
    scratchDir: parseWith(scratchSchema, env).SHOUTORY_SCRATCH_DIR,
    mediaWorkspaceMaxBytes: parseWith(workspaceCapSchema, env).SHOUTORY_MEDIA_WORKSPACE_MAX_BYTES,
    databaseUrls: Object.fromEntries(
      URL_ROLES[http.data.SHOUTORY_ROLE].map((r) => [r, secret(roleVariable("SHOUTORY_DATABASE_URL_", r))]),
    ),
  };
}

export function assertUtc(env: Env): void {
  if (env.TZ !== "UTC") throw new ConfigError("TZ", "TZ must be UTC");
}
