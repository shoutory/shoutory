import { randomUUID } from "node:crypto";
import { SealedSecret } from "@shoutory/core/crypto";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ChannelProvider, createCredentialService } from "../../src/channels/credentials.js";
import { runPurges } from "../../src/jobs/purge.js";
import { revokeWorkspaceTokens } from "../../src/jobs/purge-revoke.js";
import { createLogger } from "../../src/logging/logger.js";
import { type HeadStore, headStore } from "../support/audit-seed.js";
import { connectChannel, ledgerKeys, tokenOfAccount } from "../support/ledger-credentials.js";
import { addWorkspaceMember, seedOrganization, seedWorkspace, signedUser } from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

const manifest = manifestSchema.parse({
  ...fixtureOAuthManifest,
  providerDefault: { max_length: 280, sensitive: false, tag: "x" },
});
const base = createFixtureAdapter({ baseUrl: "http://127.0.0.1:1", clientId: "c" });

let fx: Fixture;
let store: HeadStore;
let owner: { id: string };
let org: string;
const revoked: string[] = [];
let failFor: string | undefined;

const providers: Record<string, ChannelProvider> = {
  fixture_oauth: {
    manifest,
    adapter: {
      ...base,
      revoke: async (_context, grant) => {
        const token = grant.accessToken.expose();
        if (failFor !== undefined && token === tokenOfAccount(failFor))
          throw new Error("the provider refused");
        revoked.push(token);
      },
    } as typeof base,
  },
  fixture_plain: { manifest: { ...manifest, id: "fixture_plain" }, adapter: base },
};

const credentials = () =>
  createCredentialService({
    pool: fx.db.pool("worker"),
    keys: ledgerKeys,
    pepper: new SealedSecret("ledger-test-pepper-0123456789abcdef"),
    fetch,
    now: () => new Date(),
    logger: createLogger({ secrets: [], stream: { write: () => undefined } }),
    providers,
  });
const revoke = (ws: string) =>
  revokeWorkspaceTokens(
    {
      pool: fx.db.pool("worker"),
      credentials: credentials(),
      providers,
      logger: createLogger({ secrets: [], stream: { write: () => undefined } }),
    },
    ws,
  );
const purge = () =>
  runPurges({ pool: fx.db.pool("worker"), storage: store.storage, now: new Date(), revoke });

beforeAll(async () => {
  store = await headStore();
  fx = await startFixture({ storage: store.storage });
  owner = await signedUser(fx, "purge-revoke-owner");
  org = await seedOrganization(fx, owner.id);
}, 60_000);
afterAll(async () => {
  await fx.close();
  await store.drop();
});

async function inGrace(accounts: [string, string][]): Promise<string> {
  const ws = await seedWorkspace(fx, org);
  await addWorkspaceMember(fx, ws, owner.id, "owner");
  for (const [provider, account] of accounts) {
    await connectChannel(fx.db.pool("worker"), { workspace: ws, provider, account });
  }
  await fx.admin((a) =>
    a.query(
      "UPDATE app.workspaces SET deletion_requested_at = now() - interval '31 days', archived_at = now() - interval '31 days' WHERE id = $1",
      [ws],
    ),
  );
  return ws;
}
const exists = async (table: string, ws: string) =>
  (await fx.admin((a) => a.query(`SELECT 1 FROM app.${table} WHERE workspace_id = $1`, [ws]))).rowCount;
const workspaceExists = async (ws: string) =>
  (await fx.admin((a) => a.query("SELECT 1 FROM app.workspaces WHERE id = $1", [ws]))).rowCount === 1;
const states = async (ws: string) =>
  (
    await fx.admin((a) =>
      a.query("SELECT state FROM app.channel_credentials WHERE workspace_id = $1 ORDER BY id", [ws]),
    )
  ).rows.map((row) => row.state as string);

describe("a purge ends the provider tokens before the salt goes", () => {
  it("asks each provider that can revoke, skips one that cannot, then purges the workspace and its salt", async () => {
    const tag = randomUUID().slice(0, 8);
    const ws = await inGrace([
      ["fixture_oauth", `acct-a-${tag}`],
      ["fixture_plain", `acct-b-${tag}`],
    ]);
    revoked.length = 0;
    const counts = await purge();
    expect(counts.purged).toBeGreaterThanOrEqual(1);
    expect(revoked).toEqual([tokenOfAccount(`acct-a-${tag}`)]);
    expect(await workspaceExists(ws)).toBe(false);
    expect(await exists("workspace_key_salts", ws)).toBe(0);
    expect(await exists("channel_credentials", ws)).toBe(0);
  });

  it("keeps the rows and the salt while one revoke fails, and asks only the failed one again", async () => {
    const tag = randomUUID().slice(0, 8);
    const ws = await inGrace([
      ["fixture_oauth", `acct-ok-${tag}`],
      ["fixture_oauth", `acct-bad-${tag}`],
    ]);
    revoked.length = 0;
    failFor = `acct-bad-${tag}`;
    const first = await purge();
    expect(first.revoke_pending).toBeGreaterThanOrEqual(1);
    expect(await workspaceExists(ws)).toBe(true);
    expect(await exists("workspace_key_salts", ws)).toBe(1);
    expect((await states(ws)).sort()).toEqual(["destroyed", "revoking"]);
    expect(revoked).toEqual([tokenOfAccount(`acct-ok-${tag}`)]);

    failFor = undefined;
    await fx.admin((a) =>
      a.query(
        "UPDATE app.channel_credentials SET revoking_since = now() - interval '11 minutes' WHERE workspace_id = $1 AND state = 'revoking'",
        [ws],
      ),
    );
    await purge();
    expect(revoked).toEqual([tokenOfAccount(`acct-ok-${tag}`), tokenOfAccount(`acct-bad-${tag}`)]);
    expect(await workspaceExists(ws)).toBe(false);
    expect(await exists("workspace_key_salts", ws)).toBe(0);
  });
});
