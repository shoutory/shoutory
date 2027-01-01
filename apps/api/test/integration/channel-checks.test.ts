import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SealedSecret } from "@shoutory/core/crypto";
import { cloneTemplate, readTestEnv, type TestDatabase, withAdminClient } from "@shoutory/db/testing";
import { builtInManifests, createBuiltInAdapters } from "@shoutory/provider-registry";
import type { InspectInput, ProviderAdapter } from "@shoutory/provider-sdk/adapter";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import type { ProviderResult } from "@shoutory/provider-sdk/result";
import { snapshotOf } from "@shoutory/provider-sdk/snapshot";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createCredentialService } from "../../src/channels/credentials.js";
import { createHealthChecker } from "../../src/channels/health.js";
import { checkDueChannels } from "../../src/jobs/channel-checks.js";
import { sendDueNotices } from "../../src/jobs/notices/notices.js";
import { createLogger } from "../../src/logging/logger.js";
import { createFsDriver } from "../../src/storage/fs-driver.js";
import { seedWorkspace } from "../support/ledger-seed.js";
import { goodPicture, type PictureNet, pictureNet, serve } from "../support/picture-net.js";
import { keys, PEPPER } from "./auth/harness.js";

// The job that looks at channels before a post fails: what it asks the network, what it writes, and who it tells.
const env = readTestEnv();
let db: TestDatabase;
const logger = createLogger({ secrets: [], stream: { write: () => undefined } });
const admin = <T>(run: Parameters<typeof withAdminClient<T>>[2]) => withAdminClient(env, db.name, run);
const rows = (sql: string, params: unknown[] = []) =>
  admin(async (client) => (await client.query(sql, params)).rows);
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
});
afterAll(() => db.drop());

const answers = new Map<string, ProviderResult>();
// Answered to the first look only, and what a look waits for before it answers.
const atFirst = new Map<string, ProviderResult>();
const heldBack = new Map<string, Promise<void>>();
const asked: string[] = [];
// The server each read was told the account lives on.
const servers = new Map<string, string | undefined>();
const fixture = {
  ...createFixtureAdapter({ baseUrl: "https://fixture.example.test" }),
  inspect: async (_context: unknown, input: InspectInput): Promise<ProviderResult> => {
    const account = input.providerAccountId ?? "";
    asked.push(account);
    servers.set(account, input.instanceHost);
    await heldBack.get(account);
    const once = atFirst.get(account);
    atFirst.delete(account);
    return once ?? answers.get(account) ?? { ok: true, effect: "none" };
  },
  refresh: async (): Promise<ProviderResult> => ({
    ok: true,
    effect: "none",
    credential: {
      accessToken: new SealedSecret("fresh-access-1"),
      refreshToken: new SealedSecret("fresh-refresh-1"),
    },
  }),
};
// Telegram refuses the bot's token on every call.
const refusingTelegram: typeof fetch = async () =>
  new Response(JSON.stringify({ ok: false, error_code: 401, description: "Unauthorized" }), { status: 401 });
const telegram = builtInManifests
  .map((one) => manifestSchema.parse(one))
  .find((one) => one.id === "telegram");
const adapter = createBuiltInAdapters().telegram;
if (!telegram || !adapter) throw new Error("no Telegram network is built in");
const daily = manifestSchema.parse(fixtureOAuthManifest);
const providers = {
  fixture_oauth: { adapter: fixture, manifest: daily },
  // The same network, saying it is not looked at once a day.
  fixture_quiet: { adapter: fixture, manifest: { ...daily, id: "fixture_quiet", dailyCheck: false } },
  // And one that names no hosts: each account says its own server.
  fixture_hosted: {
    adapter: fixture,
    manifest: manifestSchema.parse({
      ...fixtureOAuthManifest,
      id: "fixture_hosted",
      egressHosts: undefined,
      egressHostSource: "open",
    }),
  },
  telegram: { adapter, manifest: telegram },
};
type ProviderName = keyof typeof providers;

function services() {
  const now = () => new Date();
  const credentials = createCredentialService({
    pool: db.pool("worker"),
    keys,
    pepper: new SealedSecret(PEPPER),
    fetch: refusingTelegram,
    now,
    logger,
    providers,
  });
  return { credentials, checker: createHealthChecker({ credentials, now }) };
}

async function check(limit = 50, inspectMs?: number): Promise<void> {
  await checkDueChannels({ pool: db.pool("worker"), logger, providers, limit, inspectMs, ...services() });
}
// What the check found is told by the notice job's next tick.
async function run(): Promise<void> {
  await check();
  await sendDueNotices({ pool: db.pool("worker"), logger });
}

interface Made {
  workspace: string;
  channel: string;
  account: string;
}
async function channelIn(workspace: string, provider: ProviderName = "fixture_oauth", refresh?: string) {
  const account = `-${randomUUID().replaceAll(/\D/g, "").slice(0, 9)}${asked.length}`;
  const made = await services().credentials.connect({
    principal: { principalKind: "job", principalId: randomUUID(), workspaceIds: [workspace] },
    workspaceId: workspace,
    identity: {
      providerId: provider,
      accountKind: "profile",
      providerAccountId: account,
      displayName: "Shop",
    },
    tokens: { access_token: "42:tg-test", ...(refresh ? { refresh_token: refresh } : {}) },
    accessExpiresAt: new Date(Date.now() + 30 * 86_400_000),
    snapshot: snapshotOf(providers[provider].manifest, new Date()),
    audit: { requestId: "req-check", ipHmac: null },
  });
  return { workspace, channel: made.channelId, account } satisfies Made;
}
const newWorkspace = () => admin((client) => seedWorkspace(client));
const channel = async (provider?: ProviderName) => channelIn(await newWorkspace(), provider);
const lastSeen = ({ channel: id }: Made, ago: string) =>
  rows("UPDATE app.channels SET health_checked_at = now() - $2::interval WHERE id = $1", [id, ago]);

// A post due in ten minutes, on a channel looked at an hour ago: only the look before a post can pick it.
async function postDue(made: Made, held = false): Promise<void> {
  await rows("UPDATE app.channels SET health_checked_at = now() - interval '1 hour' WHERE id = $1", [
    made.channel,
  ]);
  const [post] = await rows(
    `INSERT INTO app.posts (workspace_id, author_kind, author_id, status)
     SELECT $1, 'user', user_id, 'scheduled' FROM app.workspace_members WHERE workspace_id = $1 LIMIT 1
     RETURNING id`,
    [made.workspace],
  );
  await rows(
    `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, due_at, held_at)
     VALUES ($1, $2, $3, 'scheduled', now() + interval '10 minutes', CASE WHEN $4 THEN now() END)`,
    [made.workspace, post?.id, made.channel, held],
  );
}

const stateOf = async ({ channel: id }: Made) =>
  (await rows("SELECT connection_state, health FROM app.channels WHERE id = $1", [id]))[0];
const asksFor = ({ account }: Made) => asked.filter((one) => one === account).length;
const toldAtRisk = async ({ workspace }: Made) =>
  (
    await rows("SELECT 1 FROM app.notifications WHERE workspace_id = $1 AND kind = 'channel_at_risk'", [
      workspace,
    ])
  ).length;
const reconnectEvents = async ({ workspace }: Made) =>
  (
    await rows("SELECT 1 FROM app.outbox WHERE workspace_id = $1 AND type = 'channel.needs_reconnect'", [
      workspace,
    ])
  ).length;
const failed = (errorClass: string, providerCode?: string) =>
  ({ ok: false, effect: "none", errorClass, ...(providerCode ? { providerCode } : {}) }) as ProviderResult;

describe("an answer that proves nothing about the channel", () => {
  it.each([
    ["a timeout", failed("unknown")],
    ["a 429", failed("rate_limited")],
    ["a 5xx", failed("transient")],
  ])("%s marks it degraded and tells nobody", async (_name, answer) => {
    const made = await channel();
    answers.set(made.account, answer);
    await postDue(made);
    await run();
    expect([asksFor(made), await stateOf(made), await toldAtRisk(made), await reconnectEvents(made)]).toEqual(
      [1, { connection_state: "connected", health: "degraded" }, 0, 0],
    );
  });

  it.each([
    ["a 403", failed("permanent", "forbidden"), "failing"],
    ["a missing scope", failed("permanent", "missing_scope"), "failing"],
  ])("%s disconnects nothing", async (_name, answer, health) => {
    const made = await channel();
    answers.set(made.account, answer);
    await postDue(made);
    await run();
    expect([await stateOf(made), await reconnectEvents(made)]).toEqual([
      { connection_state: "connected", health },
      0,
    ]);
  });
});

describe("a confirmed revocation", () => {
  it("disconnects once, with no second notice", async () => {
    const made = await channel();
    answers.set(made.account, failed("auth_revoked"));
    await postDue(made);
    await run();
    await run();
    expect([(await stateOf(made))?.connection_state, await reconnectEvents(made)]).toEqual([
      "needs_reconnect",
      1,
    ]);
    expect(await toldAtRisk(made)).toBe(0);
  });

  it("is confirmed on the Telegram path", async () => {
    const made = await channel("telegram");
    await postDue(made);
    await run();
    expect([(await stateOf(made))?.connection_state, await reconnectEvents(made)]).toEqual([
      "needs_reconnect",
      1,
    ]);
  });
});

describe("a stale access token", () => {
  it("with a working refresh token reads ok and tells nobody", async () => {
    const made = await channelIn(await newWorkspace(), "fixture_oauth", "stale-refresh-1");
    atFirst.set(made.account, failed("auth_revoked"));
    await postDue(made);
    await run();
    expect([asksFor(made), await stateOf(made), await toldAtRisk(made), await reconnectEvents(made)]).toEqual(
      [2, { connection_state: "connected", health: "ok" }, 0, 0],
    );
  });
});

describe("a network whose accounts live on servers a person names", () => {
  it("is asked at the account's own server", async () => {
    const made = await channel("fixture_hosted");
    await rows("UPDATE app.channels SET instance_host = 'accounts.example.test' WHERE id = $1", [
      made.channel,
    ]);
    await postDue(made);
    await run();
    expect(servers.get(made.account)).toBe("accounts.example.test");
  });
});

describe("a network that does not answer", () => {
  const never = new Promise<void>(() => undefined);

  it("does not hold up the checks of the other channels", async () => {
    const made: Made[] = [];
    for (let i = 0; i < 7; i += 1) {
      made.push(await channel());
      await postDue(made[i] as Made);
    }
    const [silent, ...others] = made as [Made, ...Made[]];
    const release = Promise.withResolvers<void>();
    heldBack.set(silent.account, release.promise);
    const running = check(50, 600_000);
    // The silent one is let go only once every other channel was asked, which groups of five never reach.
    await expect.poll(() => others.map(asksFor), { timeout: 10_000 }).toEqual([1, 1, 1, 1, 1, 1]);
    release.resolve();
    await running;
  });

  it("is given up after the limit and shows as degraded", async () => {
    const made = await channel();
    heldBack.set(made.account, never);
    await postDue(made);
    await check(50, 50);
    expect(await stateOf(made)).toEqual({ connection_state: "connected", health: "degraded" });
  });
});

describe("which channels are claimed", () => {
  it("refuses the claim to the app role", async () => {
    await expect(db.pool("app").query("SELECT * FROM app.channel_checks_due(1)")).rejects.toMatchObject({
      code: "42501",
    });
  });

  it.each(["archived_at", "deletion_requested_at"])("leaves out a workspace with %s set", async (column) => {
    const [gone, live] = [await channel(), await channel()];
    await postDue(gone);
    await postDue(live);
    await rows(`UPDATE app.workspaces SET ${column} = now() WHERE id = $1`, [gone.workspace]);
    await run();
    expect([asksFor(gone), asksFor(live)]).toEqual([0, 1]);
  });

  it("does not count a post a client holds as due", async () => {
    const [held, open] = [await channel(), await channel()];
    await postDue(held, true);
    await postDue(open);
    await run();
    expect([asksFor(held), asksFor(open)]).toEqual([0, 1]);
  });

  it("is checked once by two workers, and not again within a minute of a check by hand", async () => {
    const [raced, seen] = [await channel(), await channel()];
    await postDue(raced);
    await postDue(seen);
    await lastSeen(seen, "30 seconds");
    await Promise.all([check(), check()]);
    expect([asksFor(raced), asksFor(seen)]).toEqual([1, 0]);
  });

  it("is checked only before a post where its network is not looked at daily", async () => {
    const [idle, due] = [await channel("fixture_quiet"), await channel("fixture_quiet")];
    await lastSeen(idle, "48 hours");
    await postDue(due);
    await run();
    expect([asksFor(idle), asksFor(due)]).toEqual([0, 1]);
  });

  it("takes a channel with a post due before one that is only a day old, when a run is full", async () => {
    await check(500);
    const [stale, due] = [await channel(), await channel()];
    await lastSeen(stale, "48 hours");
    await postDue(due);
    await check(1);
    expect([asksFor(stale), asksFor(due)]).toEqual([0, 1]);
  });
});

describe("the notice of a channel at risk", () => {
  const refused = failed("permanent", "forbidden");

  it("is one for ten due posts, after one check", async () => {
    const made = await channel();
    answers.set(made.account, refused);
    for (let post = 0; post < 10; post += 1) await postDue(made);
    await run();
    await run();
    expect([asksFor(made), await toldAtRisk(made)]).toEqual([1, 1]);
  });

  it("comes again when the channel fails again after being fine", async () => {
    const made = await channel();
    const seen: number[] = [];
    for (const answer of [refused, refused, { ok: true, effect: "none" } as const, refused]) {
      answers.set(made.account, answer);
      await lastSeen(made, "48 hours");
      await run();
      seen.push(await toldAtRisk(made));
    }
    expect(seen).toEqual([1, 1, 1, 2]);
  });

  it("is not sent where the network refused nothing", async () => {
    const made = await channel();
    await rows("UPDATE app.channel_credentials SET state = 'destroyed' WHERE channel_id = $1", [
      made.channel,
    ]);
    await postDue(made);
    await run();
    expect([await stateOf(made), asksFor(made), await toldAtRisk(made)]).toEqual([
      { connection_state: "connected", health: "failing" },
      0,
      0,
    ]);
  });
});

let net: PictureNet;
let storageDir: string;

/** One check of everything due, with the picture network reachable and a place to keep pictures. */
async function checkWithPictures(address: string): Promise<void> {
  const connect = fixture.connect as Required<NonNullable<ProviderAdapter["connect"]>>;
  const identity: typeof connect.identity = async () => ({
    ok: true,
    effect: "none",
    identity: { providerAccountId: "shop", accountKind: "profile", displayName: "Shop", avatar: address },
  });
  const adapter = { ...fixture, connect: { ...connect, identity } };
  const pictured = { ...providers, fixture_oauth: { adapter, manifest: daily } };
  const through = net.apart(refusingTelegram);
  const now = () => new Date();
  const credentials = createCredentialService({
    pool: db.pool("worker"),
    keys,
    pepper: new SealedSecret(PEPPER),
    fetch: through,
    fetchFor: () => through,
    now,
    logger,
    providers: pictured,
  });
  const job = { credentials, checker: createHealthChecker({ credentials, now }) };
  const kept = { storage: createFsDriver(storageDir), mediaImportFetch: net.egress };
  const common = { pool: db.pool("worker"), logger, providers: pictured, limit: 50, inspectMs: undefined };
  await checkDueChannels({ ...common, ...job, ...kept });
  expect(net.strays).toEqual([]);
}

/** A channel as one connected before stands: the network's address is stored and no copy is kept. */
async function earlier(address: string) {
  const made = await channel();
  await rows("UPDATE app.channels SET avatar = $2 WHERE id = $1", [made.channel, address]);
  await lastSeen(made, "48 hours");
  return made;
}
const keyOf = async ({ channel: id }: Made) =>
  (await rows("SELECT picture_key FROM app.channels WHERE id = $1", [id]))[0]?.picture_key;

describe("the channel's regular check gives an earlier channel its picture, and a failed fetch leaves the check's verdict", () => {
  beforeAll(async () => {
    net = await pictureNet();
    storageDir = await mkdtemp(join(tmpdir(), "shoutory-check-pictures-"));
    net.answer("/good.png", serve(await goodPicture(), "image/png"));
  });
  afterAll(async () => {
    await net.close();
    await rm(storageDir, { recursive: true, force: true });
  });

  it("keeps the picture of a channel that had none", async () => {
    const made = await earlier(net.url("/good.png"));
    await checkWithPictures(net.url("/good.png"));
    expect(net.asked).toContain("/good.png");
    expect(await keyOf(made)).toEqual(expect.any(String));
    expect(await stateOf(made)).toEqual({ connection_state: "connected", health: "ok" });
  });

  it.each([
    ["answers", { ok: true, effect: "none" } as ProviderResult, "ok"],
    ["marks degraded", failed("transient"), "degraded"],
  ])(
    "leaves a check that %s as it found it when the picture cannot be read",
    async (_how, answer, health) => {
      const made = await earlier(net.url("/gone.png"));
      answers.set(made.account, answer);
      await checkWithPictures(net.url("/gone.png"));
      expect(net.asked).toContain("/gone.png");
      expect(await keyOf(made)).toBeNull();
      expect(await stateOf(made)).toEqual({ connection_state: "connected", health });
    },
  );
});
