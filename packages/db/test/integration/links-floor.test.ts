import { randomBytes, randomUUID } from "node:crypto";
import type { Client } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from "vitest";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";
import { seedMembers, U, WA, WB } from "../support/members-seed.js";

// The tables of the link shortener and the UTM presets: their unique keys and cascade, the key listing and reseal, and
// the throttle scope of the test call.
const env = readTestEnv();

let db: TestDatabase;
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);
const rows = (sql: string, params: unknown[] = []) =>
  admin(async (client) => (await client.query(sql, params)).rows);
const asWorker = async (sql: string, params: unknown[] = []) =>
  (await db.pool("worker").query(sql, params)).rows;
const sealedBytes = () => [12, 48, 16, 12, 16, 48].map((n) => randomBytes(n));

async function plantChannel(workspace: string): Promise<string> {
  const [found] = await rows(
    `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name,
       connection_state)
     VALUES ($1, 'links-floor', 'profile', $2, 'links floor', 'connected') RETURNING id`,
    [workspace, randomUUID()],
  );
  return found?.id as string;
}

interface Planted {
  post: string;
  variant: string;
}
async function plantVariant(workspace: string): Promise<Planted> {
  const channel = await plantChannel(workspace);
  const [post] = await rows(
    `INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, 'user', $2, 'draft') RETURNING id`,
    [workspace, U.editor],
  );
  const [variant] = await rows(
    `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, locale, post_type, "text", parts, settings)
     VALUES ($1, $2, $3, NULL, 'text', 'links floor', '[]', '{}') RETURNING id`,
    [workspace, post?.id, channel],
  );
  return { post: post?.id as string, variant: variant?.id as string };
}

const plantShortLink = (
  workspace: string,
  p: Planted,
  longUrl: string,
  shortUrl = "https://sho.example.test/a",
) =>
  rows(
    `INSERT INTO app.short_links (workspace_id, post_id, variant_id, original, shortened)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [workspace, p.post, p.variant, longUrl, shortUrl],
  );

async function plantConfig(workspace: string, keyId: string, generation = 1): Promise<string> {
  const [found] = await rows(
    `INSERT INTO app.link_shortener_configs (workspace_id, kind, endpoint, url_field, auth_header, response_path,
       generation, key_format_version, key_key_id, key_iv, key_ciphertext, key_auth_tag, key_wrap_iv,
       key_wrap_tag, key_wrapped_dek, created_by)
     VALUES ($1, 'generic', 'https://sho.example.test/v1/shorten', 'long_url', 'authorization', 'link', $2, 1,
       $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
    [workspace, generation, keyId, ...sealedBytes(), U.admin],
  );
  return found?.id as string;
}

const plantPreset = (workspace: string, name: string) =>
  rows(
    `INSERT INTO app.utm_presets (workspace_id, name, source, medium, campaign, created_by)
     VALUES ($1, $2, 'newsletter', 'email', 'launch', $3) RETURNING id`,
    [workspace, name, U.editor],
  );

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await admin(seedMembers);
  for (const workspace of [WA, WB])
    await rows("INSERT INTO app.workspace_key_salts (workspace_id, salt) VALUES ($1, $2)", [
      workspace,
      randomBytes(32),
    ]);
});
afterAll(() => db.drop());
afterEach(async () => {
  await rows("DELETE FROM app.short_links");
  await rows("DELETE FROM app.utm_presets");
  await rows("DELETE FROM app.link_shortener_configs");
});

// Row security per table, the runtime grants and the definer callers are asserted by the catalogue, the isolation
// matrix and the runtime-grants tests; this file keeps what only these tables have.
describe("the link tables keep their keys and their cascade", () => {
  it("a short link cannot name a post and a variant of another workspace", async () => {
    const [mine, theirs] = [await plantVariant(WA), await plantVariant(WB)];
    await expect(
      plantShortLink(WA, { post: mine.post, variant: theirs.variant }, "https://x.example.test/1"),
    ).rejects.toMatchObject({ code: "23503" });
  });

  it("a short link row is unique by variant and long URL, and two long URLs may share one short URL", async () => {
    const p = await plantVariant(WA);
    await plantShortLink(WA, p, "https://a.example.test/one", "https://sho.example.test/same");
    await plantShortLink(WA, p, "https://a.example.test/two", "https://sho.example.test/same");
    await expect(
      plantShortLink(WA, p, "https://a.example.test/one", "https://sho.example.test/other"),
    ).rejects.toMatchObject({ code: "23505" });
  });

  it("a preset name is unique per workspace ignoring case, and free in another workspace", async () => {
    await plantPreset(WA, "Launch");
    await expect(plantPreset(WA, "LAUNCH")).rejects.toMatchObject({ code: "23505" });
    await expect(plantPreset(WB, "Launch")).resolves.toHaveLength(1);
  });

  it("one config per workspace", async () => {
    await plantConfig(WA, "k1");
    await expect(plantConfig(WA, "k1")).rejects.toMatchObject({ code: "23505" });
  });

  it("deleting a variant or its post removes its short links", async () => {
    const [byVariant, byPost] = [await plantVariant(WA), await plantVariant(WA)];
    await plantShortLink(WA, byVariant, "https://a.example.test/v");
    await plantShortLink(WA, byPost, "https://a.example.test/p");
    await rows("DELETE FROM app.post_variants WHERE id = $1", [byVariant.variant]);
    expect(await rows("SELECT original FROM app.short_links")).toEqual([
      { original: "https://a.example.test/p" },
    ]);
    await rows("DELETE FROM app.post_variants WHERE id = $1", [byPost.variant]);
    await rows("DELETE FROM app.posts WHERE id = $1", [byPost.post]);
    expect(await rows("SELECT 1 FROM app.short_links")).toEqual([]);
  });
});

describe("sealed_key_ids and the reseal of the shortener key", () => {
  it("lists the shortener key and still lists the keys of every earlier sealed table", async () => {
    const [app] = await rows(
      `INSERT INTO app.provider_instance_apps (provider_id, instance_host, client_id, secret_iv, secret_ciphertext,
         secret_auth_tag, secret_wrap_iv, secret_wrap_tag, secret_wrapped_dek, secret_key_id, secret_format_version,
         secret_generation)
       VALUES ('fixture_oauth', $1, 'client-links-1', $2, $3, $4, $5, $6, $7, 'ia-links', 1, 1) RETURNING id`,
      [`${randomUUID()}.example.test`, ...sealedBytes()],
    );
    expect(app?.id).toBeDefined();
    await plantConfig(WA, "links-key");
    const channel = await plantChannel(WA);
    await rows(
      `INSERT INTO app.channel_credentials (workspace_id, channel_id, generation, kind, format_version, key_id, iv,
         ciphertext, auth_tag, wrap_iv, wrap_tag, wrapped_dek)
       VALUES ($1, $2, 1, 'channel_token', 1, 'cred-links', $3, $4, $5, $6, $7, $8)`,
      [WA, channel, ...sealedBytes()],
    );
    const listed = (await asWorker("SELECT key_id FROM app.sealed_key_ids()")).map((r) => r.key_id);
    expect(listed).toEqual(expect.arrayContaining(["links-key", "ia-links", "cred-links"]));
  });

  it("the batch returns a config not under the active key with its workspace salt, and the write moves it", async () => {
    const id = await plantConfig(WA, "k1", 3);
    await plantConfig(WB, "k2");
    const found = await asWorker("SELECT * FROM app.link_shortener_configs_reseal_batch(10, 'k2', NULL)");
    const [salt] = await rows("SELECT salt FROM app.workspace_key_salts WHERE workspace_id = $1", [WA]);
    expect(found.map((r) => [r.id, r.workspace_id, r.generation])).toEqual([[id, WA, 3]]);
    expect(found[0]?.salt).toEqual(salt?.salt);
    const [iv, ciphertext, tag, wrapIv, wrapTag, dek] = sealedBytes();
    const wrote = await asWorker(
      "SELECT app.link_shortener_configs_reseal_write($1, $2, $3, $4, $5, $6, $7, $8, 'k2', 1) AS outcome",
      [id, 3, ciphertext, iv, tag, wrapIv, wrapTag, dek],
    );
    const [moved] = await rows(
      "SELECT key_key_id, generation FROM app.link_shortener_configs WHERE id = $1",
      [id],
    );
    expect([wrote[0]?.outcome, moved]).toEqual(["resealed", { key_key_id: "k2", generation: 4 }]);
    const stale = await asWorker(
      "SELECT app.link_shortener_configs_reseal_write($1, $2, $3, $4, $5, $6, $7, $8, 'k2', 1) AS outcome",
      [id, 3, ciphertext, iv, tag, wrapIv, wrapTag, dek],
    );
    expect(stale[0]?.outcome).toBe("busy");
  });
});

describe("the throttle of the test call", () => {
  it("takes tokens from the shortener_test scope", async () => {
    const taken = await db
      .pool("app")
      .query("SELECT * FROM app.bucket_take($1, 'shortener_test', 1)", [randomBytes(32).toString("hex")]);
    expect(taken.rows[0]?.allowed).toBe(true);
  });
});
