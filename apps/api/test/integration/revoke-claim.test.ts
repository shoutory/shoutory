import { randomUUID } from "node:crypto";
import { SealedSecret } from "@shoutory/core/crypto";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ChannelProvider, createCredentialService } from "../../src/channels/credentials.js";
import { finishRevoking } from "../../src/jobs/ledger/revoking.js";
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

// The adapter counts each provider revoke by token. A token with a hold stops its first call inside the provider until
// the test lets it go, so a second run provably overlaps the first.
const calls = new Map<string, number>();
interface Hold {
  enter: () => void;
  gate: Promise<void>;
  taken: boolean;
}
const holds = new Map<string, Hold>();

function holdFirstCall(account: string): { entered: Promise<void>; release: () => void } {
  let enter: () => void = () => undefined;
  let release: () => void = () => undefined;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  holds.set(tokenOfAccount(account), { enter, gate, taken: false });
  return { entered, release };
}
const callsOf = (account: string) => calls.get(tokenOfAccount(account)) ?? 0;

const providers: Record<string, ChannelProvider> = {
  fixture_oauth: {
    manifest,
    adapter: {
      ...base,
      revoke: async (_context, grant) => {
        const token = grant.accessToken.expose();
        calls.set(token, (calls.get(token) ?? 0) + 1);
        const hold = holds.get(token);
        if (hold && !hold.taken) {
          hold.taken = true;
          hold.enter();
          await hold.gate;
        }
      },
    } as typeof base,
  },
};

const silent = () => createLogger({ secrets: [], stream: { write: () => undefined } });
const credentials = () =>
  createCredentialService({
    pool: fx.db.pool("worker"),
    keys: ledgerKeys,
    pepper: new SealedSecret("ledger-test-pepper-0123456789abcdef"),
    fetch,
    now: () => new Date(),
    logger: silent(),
    providers,
  });
const sweep = () =>
  finishRevoking({ pool: fx.db.pool("worker"), credentials: credentials(), providers, logger: silent() });
const revokeWorkspace = (ws: string) =>
  revokeWorkspaceTokens(
    { pool: fx.db.pool("worker"), credentials: credentials(), providers, logger: silent() },
    ws,
  );
const purge = () =>
  runPurges({
    pool: fx.db.pool("worker"),
    storage: store.storage,
    ledger: store.storage,
    now: new Date(),
    revoke: revokeWorkspace,
  });

beforeAll(async () => {
  store = await headStore();
  fx = await startFixture({ storage: store.storage });
  owner = await signedUser(fx, "revoke-claim-owner");
  org = await seedOrganization(fx, owner.id);
}, 60_000);
afterAll(async () => {
  await fx.close();
  await store.drop();
});

async function workspaceWith(
  accounts: string[],
  inGrace: boolean,
): Promise<{ ws: string; channels: string[] }> {
  const ws = await seedWorkspace(fx, org);
  await addWorkspaceMember(fx, ws, owner.id, "owner");
  const channels: string[] = [];
  for (const account of accounts) {
    channels.push(
      await connectChannel(fx.db.pool("worker"), { workspace: ws, provider: "fixture_oauth", account }),
    );
  }
  if (inGrace) {
    await fx.admin((a) =>
      a.query(
        "UPDATE app.workspaces SET deletion_requested_at = now() - interval '31 days', archived_at = now() - interval '31 days' WHERE id = $1",
        [ws],
      ),
    );
  }
  return { ws, channels };
}
const leftRevoking = (channel: string, minutesAgo: number) =>
  fx.admin((a) =>
    a.query(
      `UPDATE app.channel_credentials SET state = 'revoking', revoking_since = now() - make_interval(mins => $2)
       WHERE channel_id = $1`,
      [channel, minutesAgo],
    ),
  );
const credentialStates = async (channel: string) =>
  (
    await fx.admin((a) =>
      a.query("SELECT state FROM app.channel_credentials WHERE channel_id = $1 ORDER BY id", [channel]),
    )
  ).rows.map((row) => row.state as string);
const exists = async (table: string, ws: string) =>
  (await fx.admin((a) => a.query(`SELECT 1 FROM app.${table} WHERE workspace_id = $1`, [ws]))).rowCount;
const workspaceExists = async (ws: string) =>
  (await fx.admin((a) => a.query("SELECT 1 FROM app.workspaces WHERE id = $1", [ws]))).rowCount === 1;

describe("a credential left revoking is ended at the provider once while a claim holds", () => {
  it("a second sweep that starts while the first is inside the provider call skips the credential", async () => {
    const account = `sweep-held-${randomUUID().slice(0, 8)}`;
    const {
      channels: [channel = ""],
    } = await workspaceWith([account], false);
    await leftRevoking(channel, 11);
    const held = holdFirstCall(account);
    const first = sweep();
    try {
      await held.entered;
      await sweep();
    } finally {
      held.release();
    }
    await first;
    expect(callsOf(account)).toBe(1);
    expect(await credentialStates(channel)).toEqual(["destroyed"]);
  }, 30_000);

  it("a channel with two revoking credential rows is one candidate and ends once", async () => {
    const account = `sweep-two-rows-${randomUUID().slice(0, 8)}`;
    const {
      channels: [channel = ""],
    } = await workspaceWith([account], false);
    await leftRevoking(channel, 11);
    await fx.admin((a) =>
      a.query(
        `INSERT INTO app.channel_credentials (workspace_id, channel_id, generation, kind, format_version, key_id, iv,
           ciphertext, auth_tag, wrap_iv, wrap_tag, wrapped_dek, state, revoking_since)
         SELECT workspace_id, channel_id, generation, 'webhook_url', format_version, key_id, iv, ciphertext, auth_tag,
           wrap_iv, wrap_tag, wrapped_dek, 'revoking', revoking_since
         FROM app.channel_credentials WHERE channel_id = $1`,
        [channel],
      ),
    );
    expect(await sweep()).toBe(1);
    expect(callsOf(account)).toBe(1);
    expect(await credentialStates(channel)).toEqual(["destroyed", "destroyed"]);
  }, 30_000);

  it("pin, green before the fix: a claim older than ten minutes is taken again by the next sweep", async () => {
    const account = `sweep-expired-${randomUUID().slice(0, 8)}`;
    const {
      channels: [channel = ""],
    } = await workspaceWith([account], false);
    await leftRevoking(channel, 11);
    const held = holdFirstCall(account);
    const first = sweep();
    try {
      await held.entered;
      await leftRevoking(channel, 11);
      await sweep();
    } finally {
      held.release();
    }
    await first;
    expect(callsOf(account)).toBe(2);
    expect(await credentialStates(channel)).toEqual(["destroyed"]);
  }, 30_000);
});

describe("a purge never ends a token another process is ending, and never deletes under it", () => {
  it("two purge runs over one workspace in its grace revoke each token once", async () => {
    const account = `purge-once-${randomUUID().slice(0, 8)}`;
    await workspaceWith([account], true);
    const held = holdFirstCall(account);
    const first = purge();
    try {
      await held.entered;
      await purge();
    } finally {
      held.release();
    }
    await first;
    expect(callsOf(account)).toBe(1);
  }, 30_000);

  it("keeps the workspace row and its salt while another run holds the claim", async () => {
    const account = `purge-waits-${randomUUID().slice(0, 8)}`;
    const { ws, channels } = await workspaceWith([account], true);
    const held = holdFirstCall(account);
    const first = purge();
    try {
      await held.entered;
      await purge();
      expect(await workspaceExists(ws)).toBe(true);
      expect(await exists("workspace_key_salts", ws)).toBe(1);
      expect(await credentialStates(channels[0] ?? "")).toEqual(["revoking"]);
    } finally {
      held.release();
    }
    await first;
  }, 30_000);
});
