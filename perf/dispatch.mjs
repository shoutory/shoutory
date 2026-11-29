// Build first (`pnpm build`), then run alone from the repository root, on the database the integration tests use:
//
//   node perf/dispatch.mjs [targets for the delay run, default 200] [seconds they are spread over, default 120]
//
// The worker is started with a media storage, because it reads one at start-up even when no media is sent, and the
// seeded channel is stored with a credential through the credential service, because the worker opens one for every
// post it claims: without it every send is retried and none is ever published.
// The batch cost is measured against the 64-subtransaction cache of PostgreSQL 18 (`PGPROC_MAX_CACHED_SUBXIDS`).
// The delay of a post is `operation_attempts.effect_started_at - operations.due_at` of its committing attempt: the
// claim, the re-read and the prepare step are all in it, so it overstates the claim delay (there is no `claimed_at`).
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { percentile, wholeArgument } from "./baseline/api-latency.mjs";

const root = new URL("../", import.meta.url);
const load = (path) => import(new URL(path, root).href);
const { readTestEnv, createTemplate, cloneTemplate, withAdminClient, withDatabase, dropDatabase } =
  await load("packages/db/dist/testing/template.js");
const { withSystem } = await load("packages/db/dist/context/with-system.js");
const { startFixtureSimulator } = await load("packages/testkit/dist/fixture-provider/simulator.js");
const { createFixtureAdapter } = await load("packages/testkit/dist/fixture-provider/adapter.js");
const { fixtureManifest } = await load("packages/testkit/dist/fixture-provider/manifest.js");
const { createRegistry } = await load("packages/provider-sdk/dist/registry.js");
const { providersArgument } = await load("packages/core/dist/ledger/client.js");
const { EnvKeyProvider } = await load("packages/core/dist/crypto/keys.js");
const { SealedSecret } = await load("packages/core/dist/crypto/envelope.js");
const { startWorker } = await load("apps/api/dist/jobs/worker.js");
const { createLogger } = await load("apps/api/dist/logging/logger.js");
const { createFsDriver } = await load("apps/api/dist/storage/fs-driver.js");
const { createCredentialService } = await load("apps/api/dist/channels/credentials.js");

let scratch;
const DELAY_TARGETS = wholeArgument(2, 200, "the number of targets");
const SPREAD_SECONDS = wholeArgument(3, 120, "the spread in seconds");
const SUBXID_SIZES = [32, 64, 65, 500];
const env = readTestEnv();
const { installJobs } = await load("apps/api/dist/jobs/install.js");
const template = await createTemplate(env);
await installJobs(withDatabase(env.roleUrls.owner, template), ["publish.perf", "reconcile.perf"]);
const logger = createLogger({ secrets: [], stream: { write: () => undefined } });
const log = (line) => process.stderr.write(`${line}\n`);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const manifest = {
  ...fixtureManifest,
  id: "perf",
  rateLimits: [{ name: "posts", scope: "account", key: "account", max: 10_000, windowSeconds: 86_400 }],
};
// No value is made up for an empty run: its percentiles are null.
const pct = (values, share) =>
  values.length === 0
    ? null
    : percentile(
        [...values].sort((a, b) => a - b),
        share,
      );
const round = (value) => (value === null ? null : Math.round(value * 10) / 10);

async function seedTenant(client) {
  const [user, org, workspace] = (
    await client.query("SELECT gen_random_uuid() a, gen_random_uuid() b, gen_random_uuid() c")
  ).rows.flatMap((r) => [r.a, r.b, r.c]);
  await client.query('INSERT INTO auth."user" (id, name, email, email_verified) VALUES ($1, $2, $3, true)', [
    user,
    "perf",
    `${user}@example.test`,
  ]);
  await client.query("INSERT INTO app.organizations (id, name, slug, type) VALUES ($1, 'perf', $2, 'team')", [
    org,
    `perf-${org}`,
  ]);
  await client.query(
    "INSERT INTO app.organization_members (organization_id, user_id, org_role) VALUES ($1, $2, 'owner')",
    [org, user],
  );
  await client.query(
    "INSERT INTO app.workspaces (id, organization_id, name, slug) VALUES ($1, $2, 'perf', $3)",
    [workspace, org, `perf-${workspace}`],
  );
  await client.query(
    `INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
     VALUES ($1, $2, (SELECT r.id FROM app.roles r WHERE r.workspace_id IS NULL AND r.key = 'owner'))`,
    [workspace, user],
  );
  return { user, workspace };
}

const snapshotOf = (channel) => ({
  version: 1,
  draft: {
    variants: [
      {
        channel_id: channel,
        locale: null,
        post_type: "text",
        text: "perf",
        parts: [],
        settings: {},
        media: [],
      },
    ],
  },
  resolved: {
    variants: [{ channel_id: channel, locale: null, settings: {} }],
    media: {},
    manifestDigest: {},
  },
});

// `connectChannel` stores the channel with a credential the way a connect does; the worker opens one for every claim.
async function seed(db, count, spread, connectChannel) {
  return withAdminClient(env, db.name, async (client) => {
    const { user, workspace } = await seedTenant(client);
    const channel = connectChannel
      ? await connectChannel(workspace)
      : (
          await client.query(
            `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name, connection_state)
             VALUES ($1, 'perf', 'profile', 'perf-account', 'perf-account', 'connected') RETURNING id`,
            [workspace],
          )
        ).rows[0].id;
    const snapshot = snapshotOf(channel);
    await client.query(
      `WITH p AS (INSERT INTO app.posts (workspace_id, author_kind, author_id, status)
                  SELECT $1, 'user', $2, 'scheduled' FROM generate_series(1, $3) RETURNING id),
            v AS (INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
                  SELECT $1, p.id, 1, 'scheduled', $4::jsonb, decode(repeat('ab', 32), 'hex'), $2 FROM p RETURNING id, post_id)
       INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, due_at, frozen_version_id)
       SELECT $1, v.post_id, $5, 'scheduled', now() + random() * $6 * interval '1 second', v.id FROM v`,
      [workspace, user, count, JSON.stringify(snapshot), channel, spread],
    );
  });
}

async function untilPublished(db) {
  const count = (sql) => withAdminClient(env, db.name, async (c) => (await c.query(sql)).rows);
  const deadline = Date.now() + (SPREAD_SECONDS + 300) * 1000;
  const published = async () =>
    (await count("SELECT count(*)::int n FROM app.operations WHERE state = 'published'"))[0].n;
  while (Date.now() < deadline && (await published()) < DELAY_TARGETS) await sleep(2_000);
  log(
    `states at the end: ${JSON.stringify(await count("SELECT state, reason_code, count(*)::int n FROM app.operations GROUP BY 1, 2"))}`,
  );
}

function channelConnector(db, keys, pepper) {
  const credentials = createCredentialService({
    pool: db.pool("worker"),
    keys,
    pepper,
    fetch,
    now: () => new Date(),
    logger,
    providers: {},
  });
  return async (workspace) =>
    (
      await credentials.connect({
        principal: { principalKind: "job", principalId: randomUUID(), workspaceIds: [workspace] },
        workspaceId: workspace,
        identity: {
          providerId: "perf",
          accountKind: "profile",
          providerAccountId: "perf-account",
          displayName: "perf-account",
        },
        tokens: { access_token: "perf-access-token-1" },
        accessExpiresAt: null,
        snapshot: { manifestDigest: "perf", apiVersion: "v1", sunsetAt: null, capabilities: [], limits: {} },
        audit: { requestId: "perf-seed", ipHmac: null },
      })
    ).channelId;
}

// The posts that waited over 10 s, with how long after the worker started each was due: what the wait belongs to.
async function logSlow(db, startedAt) {
  const slow = await withAdminClient(
    env,
    db.name,
    async (c) =>
      (
        await c.query(
          `SELECT extract(epoch FROM a.effect_started_at - o.due_at)::float8 AS delay,
                extract(epoch FROM o.due_at - $1::timestamptz)::float8 AS due_after_start
           FROM app.operations o JOIN app.operation_attempts a ON a.operation_id = o.id AND a.step = 'commit'
          WHERE a.effect_started_at - o.due_at > interval '10 seconds' ORDER BY due_after_start`,
          [startedAt],
        )
      ).rows,
  );
  log(`delays over 10 s (${slow.length}), due time after the worker start / delay, in seconds:`);
  for (const row of slow) log(`  ${round(row.due_after_start)} / ${round(row.delay)}`);
}

async function delayRun(tickMs) {
  const db = await cloneTemplate(env, template);
  const sim = await startFixtureSimulator();
  const keys = new EnvKeyProvider({
    SHOUTORY_ACTIVE_KEY_ID: "k1",
    SHOUTORY_KEK_K1: randomBytes(32).toString("base64"),
  });
  const pepper = new SealedSecret("perf-pepper-0123456789abcdef0123456789");
  await seed(db, DELAY_TARGETS, SPREAD_SECONDS, channelConnector(db, keys, pepper));
  const startedAt = await withAdminClient(
    env,
    db.name,
    async (c) => (await c.query("SELECT clock_timestamp() AS at")).rows[0].at,
  );
  const worker = await startWorker({
    connectionString: db.url("worker"),
    pool: db.pool("worker"),
    logger,
    role: "worker",
    media: { storage: createFsDriver(scratch), scratchDir: scratch },
    mail: { keys, pepper, smtpUrl: new SealedSecret("smtp://127.0.0.1:9"), from: "perf@example.test" },
    registry: createRegistry([manifest]),
    adapters: { perf: createFixtureAdapter({ baseUrl: sim.url }) },
    fetchFor: () => fetch,
    ledgerIntervalMs: tickMs,
  });
  await untilPublished(db);
  const delays = await withAdminClient(env, db.name, async (c) =>
    (
      await c.query(
        `SELECT extract(epoch FROM a.effect_started_at - o.due_at)::float8 AS s FROM app.operations o
         JOIN app.operation_attempts a ON a.operation_id = o.id AND a.step = 'commit'`,
      )
    ).rows.map((r) => r.s),
  );
  await logSlow(db, startedAt);
  await worker.close();
  await sim.close();
  await db.drop();
  return {
    tick: `${tickMs / 1000} s`,
    sent: delays.length,
    p50: round(pct(delays, 0.5)),
    p95: round(pct(delays, 0.95)),
    p99: round(pct(delays, 0.99)),
  };
}

async function subxidRun(count) {
  const db = await cloneTemplate(env, template);
  await seed(db, count, 0);
  const pool = db.pool("worker");
  const providers = JSON.stringify(providersArgument([manifest]));
  let waits = 0;
  let sampling = true;
  const sampler = withAdminClient(env, db.name, async (c) => {
    while (sampling) {
      waits += (
        await c.query(
          "SELECT count(*)::int n FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'SubtransSLRU'",
        )
      ).rows[0].n;
      await sleep(10);
    }
  });
  const timed = async (run) => {
    const started = performance.now();
    await run();
    return performance.now() - started;
  };
  const admit = await timed(() =>
    withSystem(pool, "ledger", (tx) =>
      tx.query("SELECT * FROM app.admit_due_targets(500, $1::jsonb)", [providers]),
    ),
  );
  const claims = [];
  for (let n = 0; n < count; n++) {
    claims.push(
      await timed(() =>
        withSystem(pool, "ledger", (tx) =>
          tx.query("SELECT * FROM app.claim_operations('publish.perf', 1, 'perf')"),
        ),
      ),
    );
  }
  const sweep = await timed(async () => {
    await withSystem(pool, "ledger", (tx) => tx.query("SELECT app.sweep_expired_leases('{}'::jsonb)"));
    await withSystem(pool, "ledger", (tx) => tx.query("SELECT app.sweep_due_moves('{}'::jsonb)"));
  });
  sampling = false;
  await sampler;
  await db.drop();
  return {
    targets: count,
    admit_ms: round(admit),
    claim_p95_ms: round(pct(claims, 0.95)),
    sweep_ms: round(sweep),
    subtrans_waits: waits,
  };
}

const table = [];
try {
  // No media is sent, but the worker is given the storage it starts with.
  scratch = mkdtempSync(join(tmpdir(), "shoutory-perf-"));
  log("delay run at the 30 s tick");
  const thirty = await delayRun(30_000);
  table.push(thirty);
  if (thirty.p95 === null || thirty.p95 > 60) {
    log("p95 is over 60 s or nothing was sent: delay run at the 15 s tick");
    table.push(await delayRun(15_000));
  }
  console.log("claim delay (s), effect_started_at - due_at:");
  console.table(table);
  const subxid = [];
  for (const size of SUBXID_SIZES) {
    log(`subtransaction run at ${size} targets`);
    subxid.push(await subxidRun(size));
  }
  console.log("batch of due targets:");
  console.table(subxid);
} finally {
  await dropDatabase(env, template);
  if (scratch) rmSync(scratch, { recursive: true, force: true });
}
