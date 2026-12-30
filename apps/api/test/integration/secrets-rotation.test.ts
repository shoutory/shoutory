import { randomBytes, randomUUID } from "node:crypto";
import { aiKeyAad } from "@shoutory/core/ai/key-aad";
import { type Aad, EnvelopeError, NIL_SCOPE, open, type StoredSecret, seal } from "@shoutory/core/crypto";
import { EnvKeyProvider } from "@shoutory/core/keys";
import { withTenant } from "@shoutory/db/context";
import { cloneTemplate, readTestEnv, type TestDatabase, withAdminClient } from "@shoutory/db/testing";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { readApp } from "../../src/channels/instance-app.js";
import { run } from "../../src/cli/main.js";
import { shortenerKeyAad } from "../../src/links/shortener.js";
import { emailLinkAad } from "../../src/mail/enqueue.js";
import type { Composition } from "../../src/main.js";
import { webhookSecretAad } from "../../src/webhooks/secret.js";
import { leaks } from "../support/canary.js";

// One rotation from k1 to k2 across every sealed table, through the CLI an operator runs.
const env = readTestEnv();
const KEK = (n: number) => Buffer.alloc(32, n).toString("base64");
const OLD = new EnvKeyProvider({ SHOUTORY_ACTIVE_KEY_ID: "k1", SHOUTORY_KEK_K1: KEK(1) });
const NEW = new EnvKeyProvider({ SHOUTORY_ACTIVE_KEY_ID: "k2", SHOUTORY_KEK_K2: KEK(2) });
const ROTATED = { SHOUTORY_ACTIVE_KEY_ID: "k2", SHOUTORY_KEK_K1: KEK(1), SHOUTORY_KEK_K2: KEK(2) };
const RETIRED = { SHOUTORY_ACTIVE_KEY_ID: "k2", SHOUTORY_KEK_K2: KEK(2) };
const TOKEN = "rotation-token-canary-1";
const CLIENT_SECRET = "rotation-client-secret-canary-1";
const VERIFIER = "rotation-verifier-canary-1";
const LINK = "https://app.example.test/auth/verify#token=rotation-link-canary-1";
const SHORTENER_KEY = "rotation-shortener-key-canary-1";
const CANARIES = [
  TOKEN,
  CLIENT_SECRET,
  VERIFIER,
  LINK,
  SHORTENER_KEY,
  "whsec_rotation-current-canary-1",
  "whsec_rotation-previous-canary-1",
];
const WS = randomUUID();
const OTHER_WS = randomUUID();
const USER = randomUUID();
const HOST = "rotation.example.test";
const PROVIDER = "fixture_oauth";
const SCOPES = "read write";

let db: TestDatabase;
const salts = new Map<string, Buffer>();
const sql = async (text: string, params: unknown[] = []) =>
  withAdminClient(env, db.name, async (admin) => (await admin.query(text, params)).rows);

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await sql(`INSERT INTO auth."user" (id, name, email, email_verified) VALUES ($1, 'rotation', $2, true)`, [
    USER,
    "rotation-1@example.test",
  ]);
  const [org] = await sql(
    "INSERT INTO app.organizations (name, slug, type) VALUES ('rotation', 'rotation', 'team') RETURNING id",
  );
  for (const [workspace, slug] of [
    [WS, "rotation-a"],
    [OTHER_WS, "rotation-b"],
  ] as const) {
    await sql("INSERT INTO app.workspaces (id, organization_id, name, slug) VALUES ($1, $2, $3, $3)", [
      workspace,
      org?.id,
      slug,
    ]);
    const [salt] = await sql(
      "INSERT INTO app.workspace_key_salts (workspace_id, salt) VALUES ($1, $2) RETURNING salt",
      [workspace, randomBytes(32)],
    );
    salts.set(workspace, salt?.salt as Buffer);
  }
  await sql(
    `INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
     SELECT $1, $2, r.id FROM app.roles AS r WHERE r.workspace_id IS NULL AND r.key = 'owner'`,
    [WS, USER],
  );
});
afterAll(() => db.drop());

const fresh = () =>
  sql(`DELETE FROM app.channel_credentials; DELETE FROM app.channels; DELETE FROM app.provider_instance_apps;
       DELETE FROM app.provider_apps; DELETE FROM app.instance_settings WHERE key LIKE 'social_%';
       DELETE FROM app.oauth_flows; DELETE FROM app.email_outbox; DELETE FROM app.link_shortener_configs;
       DELETE FROM app.webhook_endpoints; DELETE FROM app.ai_credentials`);

const sealedColumns = (s: StoredSecret) => [
  s.formatVersion,
  s.keyId,
  s.iv,
  s.ciphertext,
  s.tag,
  s.wrapIv,
  s.wrapTag,
  s.wrappedDek,
];
const storedOf = (row: Record<string, unknown>, prefix = ""): StoredSecret => ({
  formatVersion: row[`${prefix}format_version`] as number,
  keyId: row[`${prefix}key_id`] as string,
  iv: row[`${prefix}iv`] as Buffer,
  ciphertext: row[`${prefix}ciphertext`] as Buffer,
  tag: row[`${prefix}auth_tag`] as Buffer,
  wrapIv: row[`${prefix}wrap_iv`] as Buffer,
  wrapTag: row[`${prefix}wrap_tag`] as Buffer,
  wrappedDek: row[`${prefix}wrapped_dek`] as Buffer,
});
const aadOf = (scopeId: string, ownerId: string, credentialKind: Aad["credentialKind"], generation: number) =>
  ({ formatVersion: 1, scopeId, ownerId, credentialKind, generation }) as const;

interface Planted {
  kind?: string;
  leaseSeconds?: number;
}
/** Plants a channel with its sealed token, as the connect flow stores it; returns the channel id. */
type Admin = Parameters<Parameters<typeof withAdminClient>[2]>[0];
async function plantCredential(admin: Admin, o: Planted = {}): Promise<string> {
  const channel = randomUUID();
  await admin.query(
    `INSERT INTO app.channels (id, workspace_id, provider_id, account_kind, provider_account_id, display_name,
       connection_state)
     VALUES ($1::uuid, $2, $3, 'profile', $1::text, 'rotation channel', 'connected')`,
    [channel, WS, PROVIDER],
  );
  const sealed = seal(TOKEN, aadOf(WS, channel, "channel_token", 1), OLD, salts.get(WS));
  await admin.query(
    `INSERT INTO app.channel_credentials (workspace_id, channel_id, generation, kind, format_version, key_id, iv,
       ciphertext, auth_tag, wrap_iv, wrap_tag, wrapped_dek, refreshing_until, refresh_owner)
     VALUES ($1, $2, 1, $3, $4, $5, $6, $7, $8, $9, $10, $11,
       CASE WHEN $12::int IS NULL THEN NULL ELSE clock_timestamp() + make_interval(secs => $12::int) END,
       CASE WHEN $12::int IS NULL THEN NULL ELSE 'refresher-1' END)`,
    [WS, channel, o.kind ?? "channel_token", ...sealedColumns(sealed), o.leaseSeconds ?? null],
  );
  return channel;
}
const plantOne = (o: Planted = {}) => withAdminClient(env, db.name, (admin) => plantCredential(admin, o));

async function plantInstanceApp(): Promise<string> {
  const id = randomUUID();
  const sealed = seal(CLIENT_SECRET, aadOf(NIL_SCOPE, id, "provider_instance_app", 1), OLD);
  await sql(
    `INSERT INTO app.provider_instance_apps (id, provider_id, instance_host, scopes, client_id, secret_format_version,
       secret_key_id, secret_iv, secret_ciphertext, secret_auth_tag, secret_wrap_iv, secret_wrap_tag,
       secret_wrapped_dek, secret_generation)
     VALUES ($1, $2, $3, $4, 'client-rotation-1', $5, $6, $7, $8, $9, $10, $11, $12, 1)`,
    [id, PROVIDER, HOST, SCOPES, ...sealedColumns(sealed)],
  );
  return id;
}

// The operator's social sign-in secret: a sealed envelope in the instance settings, bound to its own key name.
const SOCIAL_KEY = "social_google_client_secret";
const SOCIAL_SECRET = "rotation-social-secret-canary-1";
async function plantSocialSecret(): Promise<void> {
  const sealed = seal(SOCIAL_SECRET, aadOf(NIL_SCOPE, SOCIAL_KEY, "social_client_secret", 1), OLD);
  const b64 = (value: Buffer) => value.toString("base64");
  await sql("INSERT INTO app.instance_settings (key, value) VALUES ($1, $2::jsonb)", [
    SOCIAL_KEY,
    JSON.stringify({
      formatVersion: sealed.formatVersion,
      keyId: sealed.keyId,
      iv: b64(sealed.iv),
      ciphertext: b64(sealed.ciphertext),
      tag: b64(sealed.tag),
      wrapIv: b64(sealed.wrapIv),
      wrapTag: b64(sealed.wrapTag),
      wrappedDek: b64(sealed.wrappedDek),
      generation: 1,
    }),
  ]);
}

async function storedSocial() {
  const [row] = await sql("SELECT value FROM app.instance_settings WHERE key = $1", [SOCIAL_KEY]);
  const value = row?.value as Record<string, string | number>;
  const bytes = (field: string) => Buffer.from(String(value[field]), "base64");
  const stored: StoredSecret = {
    formatVersion: Number(value.formatVersion),
    keyId: String(value.keyId),
    iv: bytes("iv"),
    ciphertext: bytes("ciphertext"),
    tag: bytes("tag"),
    wrapIv: bytes("wrapIv"),
    wrapTag: bytes("wrapTag"),
    wrappedDek: bytes("wrappedDek"),
  };
  return { value, stored };
}

async function plantProviderApp(): Promise<string> {
  const id = randomUUID();
  const sealed = seal(CLIENT_SECRET, aadOf(NIL_SCOPE, id, "provider_instance_app", 1), OLD);
  await sql(
    `INSERT INTO app.provider_apps (id, provider_id, environment, client_id, redirect_uri, secret_format_version,
       secret_key_id, secret_iv, secret_ciphertext, secret_auth_tag, secret_wrap_iv, secret_wrap_tag,
       secret_wrapped_dek, secret_generation)
     VALUES ($1, $2, 'production', 'client-rotation-2', 'https://app.example.test/x', $3, $4, $5, $6, $7, $8, $9, $10, 1)`,
    [id, PROVIDER, ...sealedColumns(sealed)],
  );
  return id;
}

async function plantShortener(): Promise<string> {
  const id = randomUUID();
  const sealed = seal(SHORTENER_KEY, shortenerKeyAad(WS, id, 1), OLD, salts.get(WS));
  await sql(
    `INSERT INTO app.link_shortener_configs (id, workspace_id, endpoint, url_field, key_format_version, key_key_id,
       key_iv, key_ciphertext, key_auth_tag, key_wrap_iv, key_wrap_tag, key_wrapped_dek, created_by)
     VALUES ($1, $2, 'https://sho.example.test/s', 'link_field', $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [id, WS, ...sealedColumns(sealed), USER],
  );
  return id;
}

// An endpoint in an overlap: the current secret and the one it replaced, each bound to its own generation.
const SIGNING = "whsec_rotation-current-canary-1";
const REPLACED = "whsec_rotation-previous-canary-1";
async function plantWebhookEndpoint(): Promise<string> {
  const id = randomUUID();
  const current = seal(SIGNING, webhookSecretAad(WS, id, 2), OLD, salts.get(WS));
  const previous = seal(REPLACED, webhookSecretAad(WS, id, 1), OLD, salts.get(WS));
  await sql(
    `INSERT INTO app.webhook_endpoints (id, workspace_id, url, event_types, generation, previous_generation,
       overlap_until, secret_format_version, secret_key_id, secret_iv, secret_ciphertext, secret_auth_tag,
       secret_wrap_iv, secret_wrap_tag, secret_wrapped_dek, previous_secret_format_version, previous_secret_key_id,
       previous_secret_iv, previous_secret_ciphertext, previous_secret_auth_tag, previous_secret_wrap_iv,
       previous_secret_wrap_tag, previous_secret_wrapped_dek)
     VALUES ($1, $2, 'https://hooks.example.test/in', '{operation.published}', 2, 1, now() + interval '1 day',
       $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
    [id, WS, ...sealedColumns(current), ...sealedColumns(previous)],
  );
  return id;
}

let webhookId = "";

async function plantFlowAndLink(): Promise<void> {
  const flow = randomUUID();
  const verifier = JSON.stringify({ code_verifier: VERIFIER });
  const sealedFlow = seal(verifier, aadOf(WS, flow, "oauth_flow", 1), OLD, salts.get(WS));
  await sql(
    `INSERT INTO app.oauth_flows (id, workspace_id, user_id, provider_id, state_hash, format_version, key_id, iv,
       ciphertext, auth_tag, wrap_iv, wrap_tag, wrapped_dek, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, now() + interval '10 minutes')`,
    [flow, WS, USER, PROVIDER, randomBytes(32), ...sealedColumns(sealedFlow)],
  );
  const mail = randomUUID();
  const link = seal(LINK, emailLinkAad(mail, null, 0), OLD);
  await sql(
    `INSERT INTO app.email_outbox (id, recipient, template, locale, vars, link_format_version, link_key_id, link_iv,
       link_ciphertext, link_auth_tag, link_wrap_iv, link_wrap_tag, link_wrapped_dek, link_generation, link_digest)
     VALUES ($1, 'rotation-1@example.test', 'verify_email', 'en', '{}', $2, $3, $4, $5, $6, $7, $8, $9, 0, $10)`,
    [mail, ...sealedColumns(link), "d".repeat(64)],
  );
}

function command(argv: string[], keys: Record<string, string>, composition?: Composition) {
  const out: string[] = [];
  const io = { stdout: (line: string) => out.push(line), stderr: (line: string) => out.push(line) };
  const done = run(argv, { SHOUTORY_DATABASE_URL_WORKER: db.url("worker"), ...keys }, io, composition);
  return { done, text: () => out.join("\n") };
}
const exitOf = (argv: string[], keys: Record<string, string>) => command(argv, keys).done;
const credentialOf = async (channel: string) =>
  (await sql("SELECT * FROM app.channel_credentials WHERE channel_id = $1", [channel]))[0] ?? {};

describe("a key rotation", () => {
  let channel = "";
  let appId = "";
  let providerAppId = "";
  let shortenerId = "";
  beforeAll(async () => {
    await fresh();
    webhookId = await plantWebhookEndpoint();
    shortenerId = await plantShortener();
    channel = await plantOne();
    appId = await plantInstanceApp();
    providerAppId = await plantProviderApp();
    await plantSocialSecret();
    await plantFlowAndLink();
  });

  it("is retired only after reseal moved email, credential and instance app rows and the last flow is purged", async () => {
    const stale = command(["secrets", "check"], ROTATED);
    expect(await stale.done).toBe(1);
    expect(stale.text()).toMatch(/not active.*k1/i);
    const reseal = command(["secrets", "reseal"], ROTATED);
    expect(await reseal.done).toBe(0);
    expect(leaks(`${stale.text()}\n${reseal.text()}`, CANARIES)).toEqual([]);
    // A flow is never resealed: it lives ten minutes, and the key stays listed until the purge took it.
    expect(await exitOf(["secrets", "check"], ROTATED)).toBe(1);
    await sql("DELETE FROM app.oauth_flows");
    expect(await exitOf(["secrets", "check"], RETIRED)).toBe(0);
  });

  it("leaves the token and the client secret readable with the old key gone, each one generation on", async () => {
    const row = await credentialOf(channel);
    expect([row.key_id, row.generation]).toEqual(["k2", 2]);
    expect(open(storedOf(row), aadOf(WS, channel, "channel_token", 2), NEW, salts.get(WS)).expose()).toBe(
      TOKEN,
    );
    const app = await withTenant(db.pool("app"), { principalKind: "user", principalId: USER }, (tx) =>
      readApp(tx, NEW, { workspaceId: WS, providerId: PROVIDER, instanceHost: HOST, scopes: SCOPES }),
    );
    expect(app?.clientSecret.expose()).toBe(CLIENT_SECRET);
    const [stored] = await sql("SELECT secret_generation FROM app.provider_instance_apps WHERE id = $1", [
      appId,
    ]);
    expect(stored?.secret_generation).toBe(2);
    const [provider] = await sql("SELECT * FROM app.provider_apps WHERE id = $1", [providerAppId]);
    expect([provider?.secret_key_id, provider?.secret_generation]).toEqual(["k2", 2]);
    const aad = aadOf(NIL_SCOPE, providerAppId, "provider_instance_app", 2);
    expect(open(storedOf(provider ?? {}, "secret_"), aad, NEW).expose()).toBe(CLIENT_SECRET);
  });

  it("moves the shortener key to the new key one generation on", async () => {
    const [row] = await sql("SELECT * FROM app.link_shortener_configs WHERE id = $1", [shortenerId]);
    expect([row?.key_key_id, row?.generation]).toEqual(["k2", 2]);
    const opened = open(storedOf(row ?? {}, "key_"), shortenerKeyAad(WS, shortenerId, 2), NEW, salts.get(WS));
    expect(opened.expose()).toBe(SHORTENER_KEY);
  });
});

// Runs after the rotation above, which planted and resealed the endpoint.
describe("a webhook endpoint in an overlap after a rotation", () => {
  it("has both secrets on the new key, each one generation on and bound to its endpoint", async () => {
    const [row] = await sql("SELECT * FROM app.webhook_endpoints WHERE id = $1", [webhookId]);
    expect([row?.generation, row?.previous_generation]).toEqual([3, 2]);
    const openedWith = (prefix: string, generation: number) =>
      open(
        storedOf(row ?? {}, prefix),
        webhookSecretAad(WS, webhookId, generation),
        NEW,
        salts.get(WS),
      ).expose();
    expect([openedWith("secret_", 3), openedWith("previous_secret_", 2)]).toEqual([SIGNING, REPLACED]);
    expect(() =>
      open(storedOf(row ?? {}, "secret_"), webhookSecretAad(WS, randomUUID(), 3), NEW, salts.get(WS)),
    ).toThrow(EnvelopeError);
  });
});

// Runs after the rotation above, which planted and resealed the secret.
describe("the social sign-in secret in the instance settings after a rotation", () => {
  it("stays readable with the old key gone, one generation on, and bound to its own key name", async () => {
    const { value, stored } = await storedSocial();
    expect([value.keyId, value.generation]).toEqual(["k2", 2]);
    expect(open(stored, aadOf(NIL_SCOPE, SOCIAL_KEY, "social_client_secret", 2), NEW).expose()).toBe(
      SOCIAL_SECRET,
    );
    expect(() =>
      open(stored, aadOf(NIL_SCOPE, "social_github_client_secret", "social_client_secret", 2), NEW),
    ).toThrow(EnvelopeError);
  });
});

describe("a resealed row is bound to its owner", () => {
  let channel = "";
  let appId = "";
  beforeAll(async () => {
    await fresh();
    channel = await plantOne();
    appId = await plantInstanceApp();
    expect(await exitOf(["secrets", "reseal"], ROTATED)).toBe(0);
  });

  it.each([
    ["the token under another channel", () => randomUUID(), 2, WS],
    ["the token under another workspace's salt", () => channel, 2, OTHER_WS],
    ["the token under its old generation", () => channel, 1, WS],
  ])("refuses to open %s", async (_case, owner, generation, saltOf) => {
    const stored = storedOf(await credentialOf(channel));
    const own = aadOf(WS, channel, "channel_token", 2);
    expect(open(stored, own, NEW, salts.get(WS)).expose()).toBe(TOKEN);
    const aad = aadOf(WS, owner(), "channel_token", generation);
    expect(() => open(stored, aad, NEW, salts.get(saltOf))).toThrow(EnvelopeError);
  });

  it("refuses to open the client secret under another row id", async () => {
    const [row] = await sql("SELECT * FROM app.provider_instance_apps WHERE id = $1", [appId]);
    const stored = storedOf(row ?? {}, "secret_");
    expect(open(stored, aadOf(NIL_SCOPE, appId, "provider_instance_app", 2), NEW).expose()).toBe(
      CLIENT_SECRET,
    );
    const aad = aadOf(NIL_SCOPE, randomUUID(), "provider_instance_app", 2);
    expect(() => open(stored, aad, NEW)).toThrow(EnvelopeError);
  });
});

describe("a rotation whose ring comes from a key loader", () => {
  const loaderOf = (ring: Record<string, string>): Composition => ({
    routes: () => undefined,
    keys: async () => new EnvKeyProvider(ring),
  });

  it("reseals under the loader's active key and then checks clean, with no key variable in the environment", async () => {
    await fresh();
    const channel = await plantOne();
    const resealed = command(["secrets", "reseal"], {}, loaderOf(ROTATED));
    expect(await resealed.done, resealed.text()).toBe(0);
    expect((await credentialOf(channel)).key_id).toBe("k2");
    const checked = command(["secrets", "check"], {}, loaderOf(RETIRED));
    expect(await checked.done, checked.text()).toBe(0);
    expect(checked.text()).toContain("under the active key k2");
  });
});

describe("a reseal that cannot finish every row", () => {
  it("counts a row under a live refresh lease as busy, exits 0, and moves it on a rerun after the lease ends", async () => {
    await fresh();
    const channel = await plantOne({ leaseSeconds: 60 });
    const first = command(["secrets", "reseal"], ROTATED);
    expect(await first.done).toBe(0);
    expect(first.text()).toContain("busy: 1");
    expect((await credentialOf(channel)).key_id).toBe("k1");
    expect(await exitOf(["secrets", "check"], ROTATED)).toBe(1);
    await sql(
      "UPDATE app.channel_credentials SET refreshing_until = clock_timestamp() - interval '1 second'",
    );
    expect(await exitOf(["secrets", "reseal"], ROTATED)).toBe(0);
    expect(await exitOf(["secrets", "check"], RETIRED)).toBe(0);
  });

  it("skips a row of a kind it cannot seal, counts it by key id, exits 1 and keeps the key listed", async () => {
    await fresh();
    await plantOne({ kind: "bot_token" });
    const result = command(["secrets", "reseal"], ROTATED);
    expect(await result.done).toBe(1);
    expect(result.text()).toContain("skipped 1 sealed under k1");
    expect(leaks(result.text(), CANARIES)).toEqual([]);
    expect(await exitOf(["secrets", "check"], ROTATED)).toBe(1);
  });

  it("stopped after its first batch and run again, leaves every row under the new key", async () => {
    await fresh();
    await withAdminClient(env, db.name, async (admin) => {
      for (let n = 0; n < 101; n += 1) await plantCredential(admin);
      await admin.query(`CREATE SEQUENCE app.rotation_writes;
        CREATE FUNCTION app.rotation_stop() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
        BEGIN IF nextval('app.rotation_writes') > 100 THEN RAISE EXCEPTION 'stopped'; END IF; RETURN NEW; END $$;
        CREATE TRIGGER rotation_stop BEFORE UPDATE ON app.channel_credentials
          FOR EACH ROW EXECUTE FUNCTION app.rotation_stop()`);
    });
    try {
      expect(await exitOf(["secrets", "reseal"], ROTATED)).toBe(1);
      const [moved] = await sql("SELECT count(*)::int AS n FROM app.channel_credentials WHERE key_id = 'k2'");
      expect(moved?.n).toBe(100);
    } finally {
      await sql(`DROP TRIGGER rotation_stop ON app.channel_credentials; DROP FUNCTION app.rotation_stop();
                 DROP SEQUENCE app.rotation_writes`);
    }
    expect(await exitOf(["secrets", "reseal"], ROTATED)).toBe(0);
    expect(await exitOf(["secrets", "check"], RETIRED)).toBe(0);
  });
});

const AI_KEY = "rotation-ai-key-canary-1";

/** An AI key of the workspace or its organization under the old key; a revoked one holds nothing sealed. */
async function plantAiKey(scope: "workspace" | "org", revoked = false): Promise<string> {
  const id = randomUUID();
  const [org] = await sql("SELECT organization_id AS id FROM app.workspaces WHERE id = $1", [WS]);
  const salt = scope === "org" ? await organizationSalt(org?.id as string) : salts.get(WS);
  const scopeId = scope === "org" ? (org?.id as string) : WS;
  const sealed = seal(AI_KEY, aiKeyAad(scopeId, id, 1), OLD, salt);
  const parts = sealedColumns(sealed).map((part) => (revoked ? null : part));
  await sql(
    `INSERT INTO app.ai_credentials (id, scope, organization_id, workspace_id, provider_kind, label, created_by,
       revoked_at, key_format_version, key_key_id, key_iv, key_ciphertext, key_auth_tag, key_wrap_iv, key_wrap_tag,
       key_wrapped_dek)
     VALUES ($1, $2, $3, $4, 'openai', 'rotation', $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
    [id, scope, org?.id, scope === "org" ? null : WS, USER, revoked ? new Date() : null, ...parts],
  );
  return id;
}

async function organizationSalt(organizationId: string): Promise<Buffer> {
  await sql(
    "INSERT INTO app.organization_key_salts (organization_id, salt) VALUES ($1, $2) ON CONFLICT DO NOTHING",
    [organizationId, randomBytes(32)],
  );
  const [row] = await sql("SELECT salt FROM app.organization_key_salts WHERE organization_id = $1", [
    organizationId,
  ]);
  return row?.salt as Buffer;
}

describe("AI keys in a rotation", () => {
  it.each(["workspace", "org"] as const)(
    "secrets check counts the key id of a key of the %s, and reseal moves it one generation on",
    async (scope) => {
      await fresh();
      const id = await plantAiKey(scope);
      const stale = command(["secrets", "check"], ROTATED);
      expect(await stale.done).toBe(1);
      expect(stale.text()).toMatch(/not active.*k1/i);
      const reseal = command(["secrets", "reseal"], ROTATED);
      expect(await reseal.done).toBe(0);
      expect(leaks(`${stale.text()}\n${reseal.text()}`, [AI_KEY])).toEqual([]);
      const [row] = await sql("SELECT * FROM app.ai_credentials WHERE id = $1", [id]);
      expect([row?.key_key_id, row?.generation]).toEqual(["k2", 2]);
      const scopeId = (scope === "org" ? row?.organization_id : WS) as string;
      const salt = scope === "org" ? await organizationSalt(scopeId) : salts.get(WS);
      const opened = open(storedOf(row ?? {}, "key_"), aiKeyAad(scopeId, id, 2), NEW, salt);
      expect(opened.expose()).toBe(AI_KEY);
      expect(await exitOf(["secrets", "check"], RETIRED)).toBe(0);
    },
  );

  it("a revoked key is neither counted nor resealed", async () => {
    await fresh();
    const id = await plantAiKey("workspace", true);
    expect(await exitOf(["secrets", "check"], RETIRED)).toBe(0);
    expect(await exitOf(["secrets", "reseal"], ROTATED)).toBe(0);
    const [row] = await sql("SELECT generation, key_ciphertext FROM app.ai_credentials WHERE id = $1", [id]);
    expect(row).toEqual({ generation: 1, key_ciphertext: null });
  });
});
