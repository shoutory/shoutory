import { randomUUID } from "node:crypto";
import { inspect } from "node:util";
import { SealedSecret } from "@shoutory/core/crypto";
import type { TenantCtx } from "@shoutory/db/context";
import { withSystem } from "@shoutory/db/context/system";
import { withAdvisoryLock } from "@shoutory/db/locks";
import { createAppPool } from "@shoutory/db/pool";
import type { ProviderAdapter } from "@shoutory/provider-sdk/adapter";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { startFixtureOAuthSimulator } from "@shoutory/testkit/fixture-oauth/simulator";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createCredentialService, sweepCredentials } from "../../src/channels/credentials.js";
import { statusReport } from "../../src/health/status.js";
import { createLogger } from "../../src/logging/logger.js";
import { leaks } from "../support/canary.js";
import { cuttable } from "../support/cut-link.js";
import { FAKE_CLIENT as CLIENT, mintTokens } from "../support/oauth-fake.js";
import { seedOrganization, seedWorkspace, signedUser } from "../support/tenancy.js";
import { type Fixture, keys, PEPPER, startFixture } from "./auth/harness.js";

let fx: Fixture;
let sim: Awaited<ReturnType<typeof startFixtureOAuthSimulator>>;
let workspace: string;
const logged: string[] = [];
const log = createLogger({ secrets: [], stream: { write: (line: string) => void logged.push(line) } });

const service = (
  egress: typeof fetch = fetch,
  pool = fx.db.pool("worker"),
  refresh?: ProviderAdapter["refresh"],
) =>
  createCredentialService({
    pool,
    keys,
    pepper: new SealedSecret(PEPPER),
    fetch: egress,
    now: () => new Date(),
    logger: log,
    providerTimeoutMs: 400,
    providers: {
      fixture_oauth: {
        adapter: {
          ...createFixtureAdapter({ baseUrl: sim.url, clientId: CLIENT }),
          ...(refresh === undefined ? {} : { refresh }),
        },
        manifest: manifestSchema.parse(fixtureOAuthManifest),
      },
    },
  });
const principal = (): TenantCtx => ({
  principalKind: "job",
  principalId: randomUUID(),
  workspaceIds: [workspace],
});

const mint = () => mintTokens(sim.url);

async function connected(
  tokens?: { access_token: string; refresh_token?: string },
  { into = workspace, expiresInMs = -1000 }: { into?: string; expiresInMs?: number } = {},
): Promise<{ channelId: string; minted: { access_token: string; refresh_token?: string } }> {
  const minted = tokens ?? (await mint());
  const made = await service().connect({
    principal: { principalKind: "job", principalId: randomUUID(), workspaceIds: [into] },
    workspaceId: into,
    identity: {
      providerId: "fixture_oauth",
      accountKind: "profile",
      providerAccountId: randomUUID(),
      displayName: "Fixture account",
    },
    tokens: {
      access_token: minted.access_token,
      ...(minted.refresh_token === undefined ? {} : { refresh_token: minted.refresh_token }),
    },
    accessExpiresAt: new Date(Date.now() + expiresInMs),
    snapshot: {
      manifestDigest: "digest-a",
      apiVersion: "v1",
      sunsetAt: null,
      capabilities: { text: true },
      limits: { text: 280 },
    },
    audit: { requestId: "req-connect", ipHmac: null },
  });
  return { channelId: made.channelId, minted };
}
const stateOf = async (channelId: string) =>
  fx.admin(
    async (c) =>
      (await c.query("SELECT connection_state, state_reason FROM app.channels WHERE id = $1", [channelId]))
        .rows[0],
  );
const markerOf = async (channelId: string) =>
  fx.admin(
    async (c) =>
      (
        await c.query(
          "SELECT generation, refresh_attempt_outcome FROM app.channel_credentials WHERE channel_id = $1",
          [channelId],
        )
      ).rows[0],
  );
const tokenCalls = () => sim.requests.filter((r) => r.method === "POST" && r.path === "/token").length;

beforeAll(async () => {
  fx = await startFixture();
  const owner = await signedUser(fx, "cred-owner");
  workspace = await seedWorkspace(fx, await seedOrganization(fx, owner.id));
  sim = await startFixtureOAuthSimulator({ now: () => new Date() });
});
afterAll(async () => {
  await sim.close();
  await fx.close();
});
beforeEach(() => {
  logged.length = 0;
});

describe("a refresh that succeeds", () => {
  it("stores the rotated tokens as the next generation; the spent refresh token is gone", async () => {
    const { channelId, minted } = await connected();
    expect(await service().refresh(workspace, channelId)).toEqual({ kind: "refreshed", generation: 2 });
    const opened = await service().open(workspace, channelId);
    expect(opened.generation).toBe(2);
    expect(opened.accessToken.expose()).not.toBe(minted.access_token);
    expect(opened.refreshToken?.expose()).not.toBe(minted.refresh_token);
  });
});

describe("a database outage between the provider's answer and the save", () => {
  it("keeps the rotated tokens and saves them when the database is back", async () => {
    const { channelId, minted } = await connected();
    const link = await cuttable(String(fx.db.pool("worker").options.connectionString));
    const pool = createAppPool(link.url, () => undefined);
    let mend: NodeJS.Timeout | undefined;
    const outage: typeof fetch = async (input, init) => {
      const answer = await fetch(input, init);
      if (String(input).endsWith("/token")) {
        link.cut();
        mend = setTimeout(link.mend, 1000);
      }
      return answer;
    };
    try {
      const result = await service(outage, pool).refresh(workspace, channelId);
      expect(result).toEqual({ kind: "refreshed", generation: 2 });
    } finally {
      clearTimeout(mend);
      await pool.end();
      await link.close();
    }
    const opened = await service().open(workspace, channelId);
    expect(opened.refreshToken?.expose()).not.toBe(minted.refresh_token);
    expect(logged.join("")).not.toContain(opened.accessToken.expose());
  });
});

describe("the lease", () => {
  it("a refresher that finds the lease held does not call the provider and reports the lost race", async () => {
    const { channelId } = await connected();
    await fx.admin((c) =>
      c.query(
        "UPDATE app.channel_credentials SET refreshing_until = clock_timestamp() + interval '60 seconds', refresh_owner = 'other', refresh_fencing = 5 WHERE channel_id = $1",
        [channelId],
      ),
    );
    const before = tokenCalls();
    expect(await service().refresh(workspace, channelId)).toEqual({ kind: "lost_race" });
    expect(tokenCalls()).toBe(before);
  });

  // The injected fetch lets a competing refresh commit before it answers invalid_grant, as a provider that rotated
  // the token for the competitor would.
  it("an invalid_grant that follows a competing commit keeps the state and the next open returns the new token", async () => {
    const { channelId, minted } = await connected();
    const racing: typeof fetch = async (input, init) => {
      if (!String(input).endsWith("/token")) return fetch(input, init);
      await fx.admin((c) =>
        c.query(
          "UPDATE app.channel_credentials SET refreshing_until = clock_timestamp() - interval '1 second' WHERE channel_id = $1",
          [channelId],
        ),
      );
      expect(await service().refresh(workspace, channelId)).toMatchObject({
        kind: "refreshed",
        generation: 2,
      });
      return new Response(JSON.stringify({ error: "invalid_grant" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    };
    expect(await service(racing).refresh(workspace, channelId)).toEqual({ kind: "lost_race" });
    expect(await stateOf(channelId)).toEqual({ connection_state: "connected", state_reason: null });
    const opened = await service().open(workspace, channelId);
    expect(opened.generation).toBe(2);
    expect(opened.refreshToken?.expose()).not.toBe(minted.refresh_token);
  });
});

const FAULT = (status: number, error?: string, headers: Record<string, string> = {}) => ({
  kind: "respond" as const,
  status,
  headers,
  ...(error ? { body: { error } } : {}),
});
// [what the provider answered, the outcome, the channel state afterwards]
type Answer = { kind: "respond"; status: number; headers?: Record<string, string>; body?: unknown };
const CLASSES: [string, Answer, object, string, string | null][] = [
  ["a 503", FAULT(503), { kind: "retry_later", refreshClass: "transient" }, "connected", null],
  // A 2xx answer that cannot be used may have spent the token: unknown, never a config or a revocation.
  [
    "a 200 answer the adapter cannot use",
    { kind: "respond", status: 200, body: { access_token: "a-token-without-lifetime" } },
    { kind: "retry_later", refreshClass: "transient" },
    "connected",
    null,
  ],
  [
    "a 200 answer whose lifetime is out of bound",
    { kind: "respond", status: 200, body: { access_token: "a-token-of-any-kind", expires_in: 31_536_001 } },
    { kind: "retry_later", refreshClass: "transient" },
    "connected",
    null,
  ],
  [
    "a 429",
    FAULT(429, undefined, { "retry-after": "3" }),
    { kind: "retry_later", refreshClass: "rate_limited" },
    "connected",
    null,
  ],
  [
    "a mapped rate-limit code",
    FAULT(400, "slow_down"),
    { kind: "retry_later", refreshClass: "rate_limited" },
    "connected",
    null,
  ],
  [
    "a mapped transient code",
    FAULT(400, "temporarily_unavailable"),
    { kind: "retry_later", refreshClass: "transient" },
    "connected",
    null,
  ],
  ["a mapped operator error", FAULT(400, "invalid_client"), { kind: "config" }, "connected", null],
  [
    "a code the manifest does not map",
    FAULT(400, "a_code_nobody_mapped"),
    { kind: "config" },
    "connected",
    null,
  ],
  [
    "a first invalid_grant",
    FAULT(400, "invalid_grant"),
    { kind: "needs_reconnect", reason: "revoked_confirmed" },
    "needs_reconnect",
    "revoked_confirmed",
  ],
];

describe("what each failure does to the channel", () => {
  it.each(CLASSES)("%s", async (_name, fault, outcome, state, reason) => {
    const { channelId, minted } = await connected();
    sim.faults.failNext("POST /token", fault);
    expect(await service().refresh(workspace, channelId)).toEqual(outcome);
    expect(await stateOf(channelId)).toEqual({ connection_state: state, state_reason: reason });
    const opened = await service().open(workspace, channelId);
    expect([opened.generation, opened.accessToken.expose(), opened.refreshToken?.expose()]).toEqual([
      1,
      minted.access_token,
      minted.refresh_token,
    ]);
  });

  it("a credential with no refresh token is not refreshed: no provider call, no state change, no marker", async () => {
    const { channelId } = await connected({ access_token: "access-token-without-refresh" });
    const before = tokenCalls();
    expect(await service().refresh(workspace, channelId)).toEqual({ kind: "no_refresh_token" });
    expect(tokenCalls()).toBe(before);
    expect(await stateOf(channelId)).toEqual({ connection_state: "connected", state_reason: null });
    expect((await markerOf(channelId)).refresh_attempt_outcome).toBeNull();
  });

  it("a timeout leaves the channel connected and the attempt unknown", async () => {
    const { channelId } = await connected();
    sim.faults.failNext("POST /token", { kind: "hang" });
    expect(await service().refresh(workspace, channelId)).toEqual({
      kind: "retry_later",
      refreshClass: "transient",
    });
    expect(await stateOf(channelId)).toEqual({ connection_state: "connected", state_reason: null });
    expect((await markerOf(channelId)).refresh_attempt_outcome).toBe("unknown");
  });
});

const alerts = () =>
  logged.filter((line) => {
    const entry = JSON.parse(line) as { msg?: string; cause?: string };
    return entry.msg === "operator_alert" && entry.cause === "token_refresh_config";
  });
const markOf = async (channelId: string): Promise<Date | null> =>
  fx.admin(
    async (c) =>
      (
        await c.query("SELECT refresh_config_since FROM app.channel_credentials WHERE channel_id = $1", [
          channelId,
        ])
      ).rows[0].refresh_config_since as Date | null,
  );
const operatorError = (egress: typeof fetch = fetch, into = workspace, channelId: string) => {
  sim.faults.failNext("POST /token", FAULT(400, "invalid_client"));
  return service(egress).refresh(into, channelId);
};
async function marked(): Promise<string> {
  const { channelId } = await connected();
  expect(await operatorError(fetch, workspace, channelId)).toEqual({ kind: "config" });
  expect(await markOf(channelId)).toBeInstanceOf(Date);
  return channelId;
}

describe("an operator error at a token refresh", () => {
  it("marks once over two attempts, logs one alert with no token, app id or provider text, and stays connected", async () => {
    const { channelId, minted } = await connected();
    for (const _attempt of [1, 2])
      expect(await operatorError(fetch, workspace, channelId)).toEqual({ kind: "config" });
    expect(alerts()).toHaveLength(1);
    const [alert] = alerts();
    expect(alert).toContain(channelId);
    expect(alert).toContain(workspace);
    for (const text of [minted.access_token, minted.refresh_token ?? "", CLIENT, "invalid_client"])
      expect(alert).not.toContain(text);
    const first = await markOf(channelId);
    expect(first).toBeInstanceOf(Date);
    await operatorError(fetch, workspace, channelId);
    expect(await markOf(channelId)).toEqual(first);
    expect(await stateOf(channelId)).toEqual({ connection_state: "connected", state_reason: null });
  });

  it.each([
    ["a timeout", { kind: "hang" as const }],
    ["a 503", FAULT(503)],
    ["a 429", FAULT(429)],
  ])("%s never marks", async (_name, fault) => {
    const { channelId } = await connected();
    sim.faults.failNext("POST /token", fault);
    expect((await service().refresh(workspace, channelId)).kind).toBe("retry_later");
    expect(alerts()).toEqual([]);
    expect(await markOf(channelId)).toBeNull();
  });

  it("marks nothing when the failure arrives after another attempt took over", async () => {
    const { channelId } = await connected();
    const overtaken: typeof fetch = async (input, init) => {
      if (String(input).endsWith("/token"))
        await fx.admin((c) =>
          c.query(
            "UPDATE app.channel_credentials SET refresh_fencing = refresh_fencing + 1 WHERE channel_id = $1",
            [channelId],
          ),
        );
      return fetch(input, init);
    };
    expect(await operatorError(overtaken, workspace, channelId)).toEqual({ kind: "lost_race" });
    expect(alerts()).toEqual([]);
    expect(await markOf(channelId)).toBeNull();
  });
});

describe("the mark of an operator error", () => {
  it("keeps a mark when a channel of another workspace refreshes well", async () => {
    const other = await seedWorkspace(fx, await seedOrganization(fx, (await signedUser(fx, "cred-mark")).id));
    const theirs = await connected(undefined, { into: other });
    const mine = await marked();
    expect((await service().refresh(other, theirs.channelId)).kind).toBe("refreshed");
    expect(await markOf(mine)).toBeInstanceOf(Date);
  });

  it("keeps the mark when a reconnect fails", async () => {
    const channelId = await marked();
    const elsewhere = service().connect({
      principal: principal(),
      workspaceId: workspace,
      identity: {
        providerId: "fixture_oauth",
        accountKind: "profile",
        providerAccountId: randomUUID(),
        displayName: "Another account",
      },
      reconnectChannelId: channelId,
      tokens: { access_token: `reconnect-token-${randomUUID()}` },
      accessExpiresAt: new Date(Date.now() + 3_600_000),
      snapshot: {
        manifestDigest: "digest-a",
        apiVersion: "v1",
        sunsetAt: null,
        capabilities: { text: true },
        limits: { text: 280 },
      },
      audit: { requestId: "req-reconnect", ipHmac: null },
    });
    await expect(elsewhere).rejects.toThrow();
    expect(await markOf(channelId)).toBeInstanceOf(Date);
  });

  it("is a cause that carries only the network and a count", async () => {
    const causeOf = async () =>
      (await statusReport({ pool: fx.db.pool("app"), manifests: [] })).causes.filter(
        (cause) => cause.cause === ("token_refresh_config" as string),
      );
    // Marked in a second workspace too: one workspace's channels alone do not speak for a network others use.
    const other = await seedWorkspace(fx, await seedOrganization(fx, (await signedUser(fx, "cred-two")).id));
    const theirs = await connected(undefined, { into: other });
    await operatorError(fetch, other, theirs.channelId);
    await marked();
    const found = await fx.admin((c) =>
      c.query(
        "SELECT count(*)::int AS n FROM app.channel_credentials WHERE refresh_config_since IS NOT NULL AND state = 'active'",
      ),
    );
    expect(await causeOf()).toEqual([
      { cause: "token_refresh_config", provider_id: "fixture_oauth", count: found.rows[0].n },
    ]);
  });
});

describe("the end of an operator error", () => {
  it("is cleared by a later refresh that succeeds", async () => {
    const channelId = await marked();
    expect((await service().refresh(workspace, channelId)).kind).toBe("refreshed");
    expect(await markOf(channelId)).toBeNull();
  });

  it("is cleared by a reconnect that works", async () => {
    const channelId = await marked();
    const found = await fx.admin((c) =>
      c.query("SELECT provider_account_id FROM app.channels WHERE id = $1", [channelId]),
    );
    await service().connect({
      principal: principal(),
      workspaceId: workspace,
      identity: {
        providerId: "fixture_oauth",
        accountKind: "profile",
        providerAccountId: String(found.rows[0].provider_account_id),
        displayName: "Fixture account",
      },
      reconnectChannelId: channelId,
      tokens: { access_token: `reconnect-token-${randomUUID()}` },
      accessExpiresAt: new Date(Date.now() + 3_600_000),
      snapshot: {
        manifestDigest: "digest-a",
        apiVersion: "v1",
        sunsetAt: null,
        capabilities: { text: true },
        limits: { text: 280 },
      },
      audit: { requestId: "req-reconnect", ipHmac: null },
    });
    expect(await markOf(channelId)).toBeNull();
  });
});

describe("a network that can no longer refresh", () => {
  const without = () =>
    createCredentialService({
      pool: fx.db.pool("worker"),
      keys,
      pepper: new SealedSecret(PEPPER),
      fetch,
      now: () => new Date(),
      logger: log,
      providerTimeoutMs: 400,
      providers: {},
    });

  it("marks a channel that has a refresh token, once, and answers config", async () => {
    const { channelId } = await connected();
    const before = tokenCalls();
    for (const _attempt of [1, 2])
      expect(await without().refresh(workspace, channelId)).toEqual({ kind: "config" });
    expect(await markOf(channelId)).toBeInstanceOf(Date);
    expect(alerts()).toHaveLength(1);
    expect(tokenCalls()).toBe(before);
  });

  it("marks no channel without a refresh token, and still answers config", async () => {
    const { channelId } = await connected({ access_token: `only-access-${randomUUID()}` });
    expect(await without().refresh(workspace, channelId)).toEqual({ kind: "config" });
    expect(await markOf(channelId)).toBeNull();
    expect(alerts()).toEqual([]);
  });
});

describe("the sweep of a marked channel", () => {
  const dueWith = async (channelId: string, sweptMinutesAgo: number | null): Promise<boolean> => {
    await fx.admin((c) =>
      c.query(
        `UPDATE app.channel_credentials SET refresh_swept_at =
           CASE WHEN $2::int IS NULL THEN NULL ELSE clock_timestamp() - make_interval(mins => $2) END
         WHERE channel_id = $1`,
        [channelId, sweptMinutesAgo],
      ),
    );
    const due = await withSystem(fx.db.pool("worker"), "credential_refresh", (tx) =>
      tx.query<{ channel_id: string }>("SELECT * FROM app.due_token_refreshes(500, 900)"),
    );
    return due.rows.some((row) => row.channel_id === channelId);
  };

  it.each([
    ["never swept", null, true],
    ["swept 14 minutes ago", 14, false],
    ["swept 16 minutes ago", 16, true],
  ])("%s", async (_name, minutes, expected) => {
    const channelId = await marked();
    expect(await dueWith(channelId, minutes)).toBe(expected);
  });
});

describe("an attempt that may have spent the token", () => {
  // An attempt whose answer was lost or unusable may have spent a rotating token: it stays unknown, so the
  // invalid_grant that follows is not a confirmed revocation.
  it.each([
    [
      "a 503 after the provider spent the token",
      { kind: "respond" as const, status: 503, afterEffect: true },
    ],
    [
      "a 200 answer that cannot be used",
      { kind: "respond" as const, status: 200, body: { access_token: "a-token-without-lifetime" } },
    ],
  ])("%s, then invalid_grant, is refresh_token_rotated_unknown", async (_name, first) => {
    const { channelId } = await connected();
    sim.faults.failNext("POST /token", first);
    expect(await service().refresh(workspace, channelId)).toEqual({
      kind: "retry_later",
      refreshClass: "transient",
    });
    sim.faults.failNext("POST /token", FAULT(400, "invalid_grant"));
    expect(await service().refresh(workspace, channelId)).toEqual({
      kind: "needs_reconnect",
      reason: "refresh_token_rotated_unknown",
    });
    expect(await stateOf(channelId)).toEqual({
      connection_state: "needs_reconnect",
      state_reason: "refresh_token_rotated_unknown",
    });
  });

  // The shape an adapter answers with for a token it cannot use: an unknown outcome under its own code.
  it("an answer the adapter marks unusable, then invalid_grant, is refresh_token_rotated_unknown", async () => {
    const { channelId } = await connected();
    const unusable = async () =>
      ({ ok: false, effect: "none", errorClass: "unknown", providerCode: "token_unusable" }) as const;
    expect(await service(fetch, fx.db.pool("worker"), unusable).refresh(workspace, channelId)).toEqual({
      kind: "retry_later",
      refreshClass: "transient",
    });
    sim.faults.failNext("POST /token", FAULT(400, "invalid_grant"));
    expect(await service().refresh(workspace, channelId)).toMatchObject({
      reason: "refresh_token_rotated_unknown",
    });
  });
});

const databaseDump = () =>
  fx.admin(async (c) => {
    const tables = await c.query(
      "SELECT schemaname, tablename FROM pg_tables WHERE schemaname IN ('app', 'auth')",
    );
    const out: string[] = [];
    for (const { schemaname, tablename } of tables.rows) {
      const found = await c.query(`SELECT t::text AS row FROM "${schemaname}"."${tablename}" AS t`);
      out.push(...found.rows.map((r) => r.row as string));
    }
    return out.join("\n");
  });

describe("no token leaves the sealed store", () => {
  it("holds for a connected, refreshed, failed and adapter-called channel", async () => {
    const { channelId, minted } = await connected();
    await service().refresh(workspace, channelId);
    const opened = await service().open(workspace, channelId);
    sim.faults.failNext("POST /token", {
      kind: "respond",
      status: 400,
      body: { error: "unmapped_code_value_7" },
    });
    const failure = await service().refresh(workspace, channelId);
    const other = await mint();
    const adapter = createFixtureAdapter({ baseUrl: sim.url, clientId: CLIENT });
    const result = await adapter.refresh?.(
      { fetch, now: () => new Date() },
      { refreshToken: new SealedSecret(other.refresh_token) },
    );
    const secrets = [
      minted.access_token,
      minted.refresh_token ?? "",
      opened.accessToken.expose(),
      opened.refreshToken?.expose() ?? "",
      other.refresh_token,
      result?.credential?.accessToken.expose() ?? "",
      result?.credential?.refreshToken?.expose() ?? "",
    ];
    expect(secrets.every((secret) => secret.length > 0)).toBe(true);
    expect(leaks(await databaseDump(), secrets)).toEqual([]);
    expect(leaks(logged.join("\n"), secrets)).toEqual([]);
    expect(
      leaks(
        [JSON.stringify(failure), JSON.stringify(result), inspect(result, { depth: 8 })].join("\n"),
        secrets,
      ),
    ).toEqual([]);
    expect(logged.join("\n")).not.toContain("unmapped_code_value_7");
    expect(logged.length).toBeGreaterThan(0);
  });
});

// A reconnect of a channel takes the channel's advisory lock, so two reconnects of one channel are ordered; a first
// connect has no channel to lock and relies on the identity key.
describe("a reconnect", () => {
  const waitsOnAdvisoryLock = async () => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const waiting = await fx.admin((c) =>
        c.query("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted"),
      );
      if (waiting.rowCount) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("the reconnect never waited for the channel's lock");
  };

  it("takes the channel's advisory lock: it waits for another holder, then lands the next generation", async () => {
    const account = randomUUID();
    const connectWith = (reconnectChannelId?: string) =>
      service().connect({
        principal: principal(),
        workspaceId: workspace,
        identity: {
          providerId: "fixture_oauth",
          accountKind: "profile",
          providerAccountId: account,
          displayName: "Fixture account",
        },
        ...(reconnectChannelId === undefined ? {} : { reconnectChannelId }),
        tokens: { access_token: `reconnect-token-${randomUUID()}` },
        accessExpiresAt: new Date(Date.now() + 3_600_000),
        snapshot: {
          manifestDigest: "digest-a",
          apiVersion: "v1",
          sunsetAt: null,
          capabilities: { text: true },
          limits: { text: 280 },
        },
        audit: { requestId: "req-reconnect", ipHmac: null },
      });
    const first = await connectWith();
    const holder = await fx.db.pool("worker").connect();
    try {
      await holder.query("BEGIN");
      await withAdvisoryLock(holder, "channel", async () => undefined, first.channelId);
      const pending = connectWith(first.channelId);
      await waitsOnAdvisoryLock();
      await holder.query("COMMIT");
      expect(await pending).toEqual({ channelId: first.channelId, generation: 2 });
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
  }, 30_000);
});

describe("a token is refreshed before it is used", () => {
  it("an expired token is refreshed first and the new one is used", async () => {
    const { channelId, minted } = await connected();
    const usable = await service().usable(workspace, channelId);
    expect(usable.kind).toBe("ok");
    if (usable.kind === "ok") expect(usable.accessToken.expose()).not.toBe(minted.access_token);
    expect((await markerOf(channelId)).generation).toBe(2);
  });

  it.each([
    ["a transient failure, the token still alive", "ok", 120_000, FAULT(503)],
    ["a transient failure, the token passed", "retry", -1000, FAULT(503)],
    ["a confirmed revocation", "revoked", -1000, FAULT(400, "invalid_grant")],
  ] as const)("%s gives %s", async (_name, kind, expiresInMs, fault) => {
    const { channelId, minted } = await connected(undefined, { expiresInMs });
    sim.faults.failNext("POST /token", fault);
    const usable = await service().usable(workspace, channelId);
    expect(usable.kind).toBe(kind);
    if (usable.kind === "ok") expect(usable.accessToken.expose()).toBe(minted.access_token);
  });

  it("a refresh held elsewhere is not repeated: the stored token is used while it lives", async () => {
    const { channelId, minted } = await connected(undefined, { expiresInMs: 120_000 });
    await fx.admin((c) =>
      c.query(
        "UPDATE app.channel_credentials SET refreshing_until = clock_timestamp() + interval '60 seconds', refresh_owner = 'other', refresh_fencing = 5 WHERE channel_id = $1",
        [channelId],
      ),
    );
    const before = tokenCalls();
    const usable = await service().usable(workspace, channelId);
    expect(tokenCalls()).toBe(before);
    expect(usable.kind === "ok" && usable.accessToken.expose()).toBe(minted.access_token);
  });
});

describe("a revocation is confirmed before the channel is moved", () => {
  it.each([
    [
      "a credential check answering 401",
      "needs_reconnect",
      { kind: "respond" as const, status: 401, body: { error: { code: "grant_revoked" } } },
    ],
    ["a credential check answering 503", "connected", FAULT(503)],
  ])("with no refresh token, %s leaves the channel %s", async (_name, state, fault) => {
    const { channelId } = await connected(
      { access_token: (await mint()).access_token },
      { expiresInMs: 3_600_000 },
    );
    sim.faults.failNext("GET /v1/account", fault);
    await service().confirmRevoked(workspace, channelId);
    expect((await stateOf(channelId)).connection_state).toBe(state);
  });

  it("confirms nothing when the adapter's refresh throws", async () => {
    const { channelId } = await connected();
    const broken = service(fetch, fx.db.pool("worker"), async () => {
      throw new Error("the refresh broke");
    });
    expect(await broken.confirmRevoked(workspace, channelId)).toBe(false);
    expect((await stateOf(channelId)).connection_state).toBe("connected");
    expect(logged.join()).not.toContain("the refresh broke");
  });

  it("confirms nothing, and does not throw, when the database goes away during the check", async () => {
    const { channelId } = await connected(
      { access_token: (await mint()).access_token },
      { expiresInMs: 3_600_000 },
    );
    const link = await cuttable(String(fx.db.pool("worker").options.connectionString));
    const pool = createAppPool(link.url, () => undefined);
    const outage: typeof fetch = async (input, init) => {
      const answer = await fetch(input, init);
      link.cut();
      return answer;
    };
    sim.faults.failNext("GET /v1/account", {
      kind: "respond",
      status: 401,
      body: { error: { code: "grant_revoked" } },
    });
    try {
      expect(await service(outage, pool).confirmRevoked(workspace, channelId)).toBe(false);
    } finally {
      link.mend();
      await pool.end();
      await link.close();
    }
    expect((await stateOf(channelId)).connection_state).toBe("connected");
  });

  it("with a refresh token, a transient or operator failure of the refresh leaves the channel connected", async () => {
    for (const fault of [FAULT(503), FAULT(400, "invalid_client")]) {
      const { channelId } = await connected();
      sim.faults.failNext("POST /token", fault);
      expect(await service().confirmRevoked(workspace, channelId)).toBe(false);
      expect((await stateOf(channelId)).connection_state).toBe("connected");
    }
  });
});

describe("the refresh sweep", () => {
  it("refreshes due channels of two workspaces, one failing channel never stops the rest, and a run is bounded by its limit", async () => {
    const other = await seedWorkspace(
      fx,
      await seedOrganization(fx, (await signedUser(fx, "cred-other")).id),
    );
    const mine = await connected();
    const theirs = await connected(undefined, { into: other });
    const broken = await connected();
    await fx.admin((c) =>
      c.query("UPDATE app.channel_credentials SET auth_tag = $2 WHERE channel_id = $1", [
        broken.channelId,
        Buffer.alloc(16),
      ]),
    );
    const sweep = (limit: number) =>
      sweepCredentials({ pool: fx.db.pool("worker"), credentials: service(), logger: log, limit });
    const before = tokenCalls();
    await sweep(1);
    expect(tokenCalls() - before).toBeLessThanOrEqual(1);
    await sweep(500);
    expect((await markerOf(mine.channelId)).generation).toBeGreaterThan(1);
    expect((await markerOf(theirs.channelId)).generation).toBeGreaterThan(1);
    expect(logged.join("\n")).toContain(broken.channelId);
    const secrets = [mine.minted, theirs.minted, broken.minted].flatMap((m) => [
      m.access_token,
      m.refresh_token ?? "",
    ]);
    expect(leaks(logged.join("\n"), secrets)).toEqual([]);
  });

  it("a refresh of one workspace never touches another's credential", async () => {
    const other = await seedWorkspace(
      fx,
      await seedOrganization(fx, (await signedUser(fx, "cred-third")).id),
    );
    const theirs = await connected(undefined, { into: other });
    await expect(service().refresh(workspace, theirs.channelId)).rejects.toThrow();
    expect((await markerOf(theirs.channelId)).generation).toBe(1);
  });
});
