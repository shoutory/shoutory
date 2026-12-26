import { randomUUID } from "node:crypto";
import { withSystem } from "@shoutory/db/context/system";
import { cloneTemplate, readTestEnv, type TestDatabase, withAdminClient } from "@shoutory/db/testing";
import type { ProviderAdapter } from "@shoutory/provider-sdk/adapter";
import { createRegistry } from "@shoutory/provider-sdk/registry";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { fixtureManifest } from "@shoutory/testkit/fixture-provider/manifest";
import { startFixtureSimulator } from "@shoutory/testkit/fixture-provider/simulator";
import { afterAll, beforeAll, inject } from "vitest";
import { createBoss } from "../../src/jobs/boss.js";
import { createLedgerTick } from "../../src/jobs/ledger/tick.js";
import { runTurn } from "../../src/jobs/ledger/turn.js";
import { createLogger } from "../../src/logging/logger.js";
import { connectChannel, ledgerCredentials } from "./ledger-credentials.js";
import { seedWorkspace } from "./ledger-seed.js";

const env = readTestEnv();
const boss = () => createBoss(state.db.url("worker"), () => undefined);
const state = {} as { db: TestDatabase; ws: string; queue: ReturnType<typeof boss> };

export function useDispatchEnv(): void {
  beforeAll(async () => {
    state.db = await cloneTemplate(env, inject("shoutoryTemplate"));
    state.ws = await admin((client) => seedWorkspace(client));
    state.queue = boss();
    await state.queue.start();
  });
  afterAll(async () => {
    await state.queue.stop({ graceful: true });
    await state.db.drop();
  });
}

export const queueOf = () => state.queue;
export const newWorkspace = () => admin((client) => seedWorkspace(client));

export const logger = createLogger({ secrets: [], stream: { write: () => undefined } });
export const workerPool = () => state.db.pool("worker");
export const appPool = () => state.db.pool("app");
export const authPool = () => state.db.pool("auth");
export const workerUrl = () => state.db.url("worker");
export const admin = <T>(run: Parameters<typeof withAdminClient<T>>[2]) =>
  withAdminClient(env, state.db.name, run);
export const READ_BACK_ONLY = {
  idempotency: { ...fixtureManifest.idempotency, resendAfterUnknown: "read_back_only" },
};
export const rows = (sql: string, params: unknown[] = []) =>
  admin(async (client) => (await client.query(sql, params)).rows as Record<string, unknown>[]);
export const ledger = (sql: string, params: unknown[] = []) =>
  withSystem(workerPool(), "ledger", (tx) => tx.query(sql, params));
export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Holds the first matching call until it is aborted (lease lost or timeout) or released, then sends it to the simulator.
export function holdFirst(match: (url: string, method: string) => boolean) {
  let armed = true;
  let release: () => void = () => undefined;
  let reached: () => void = () => undefined;
  const hit = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const held: typeof fetch = async (input, init) => {
    if (!armed || !match(String(input), init?.method ?? "GET")) return fetch(input, init);
    armed = false;
    reached();
    await new Promise<void>((resolve, reject) => {
      void released.then(resolve);
      const stop = () => reject(new DOMException("the call was aborted", "AbortError"));
      if (init?.signal?.aborted) stop();
      else init?.signal?.addEventListener("abort", stop, { once: true });
    });
    return fetch(input, init);
  };
  return { fetch: held, hit, release };
}
type Hold = ReturnType<typeof holdFirst>;
// Waits until the held call is made; a dispatch that never makes it fails the row at once instead of at its timeout.
export const called = (hold: Hold) =>
  Promise.race([
    hold.hit,
    sleep(15_000).then(() => {
      throw new Error("the held call was never made");
    }),
  ]);
export const isCommit = (url: string, method: string) => method === "POST" && url.endsWith("/v1/posts");
export const isPrepare = (url: string, method: string) => method === "POST" && url.endsWith("/v1/validate");
export const isReadBack = (url: string, method: string) =>
  method === "GET" && /\/v1\/posts\/[^/?]+$/.test(url);

interface Options {
  /** The lease of the manifest and of the operation in seconds; the call timeout is what is left of it after 10 s. */
  lease?: number;
  manifest?: Record<string, unknown>;
  hold?: Hold;
  before?: (route: string) => void | Promise<void>;
  clock?: () => Date;
  /** Changes the adapter every part of the environment uses. */
  adapter?: (built: ProviderAdapter) => ProviderAdapter;
}
// The tick and the read-back pass, in the order the worker's two loops would reach them.
async function bothPasses(loop: ReturnType<typeof createLedgerTick>): Promise<void> {
  await loop.tick();
  await loop.reconcile();
}
export async function makeEnv(o: Options = {}) {
  const lease = o.lease ?? 12;
  const commits = { count: 0 };
  const sim = await startFixtureSimulator({
    before: async (route: string) => {
      if (route === "POST /v1/posts") commits.count += 1;
      await o.before?.(route);
    },
  });
  // A provider id of its own, so a row another test left behind is never claimed by this test's tick.
  const providerId = `fx_${randomUUID().replaceAll("-", "").slice(0, 8)}`;
  const manifestWith = (extra: Record<string, unknown> = {}) => ({
    ...fixtureManifest,
    id: providerId,
    leaseSeconds: { prepare: lease, commit: lease, readBack: lease, edit: lease, delete: lease },
    ...o.manifest,
    ...extra,
  });
  const registry = createRegistry([manifestWith()]);
  const adapters: Record<string, ProviderAdapter> = {
    [providerId]: (o.adapter ?? ((built) => built))(createFixtureAdapter({ baseUrl: sim.url })),
  };
  const fetchFor = () => o.hold?.fetch ?? fetch;
  const queueName = `publish.${providerId}`;
  const common = {
    pool: workerPool(),
    boss: state.queue,
    logger,
    registry,
    adapters,
    fetchFor,
    credentials: ledgerCredentials(workerPool(), { registry, adapters, fetchFor }),
    ...(o.clock === undefined ? {} : { clock: o.clock }),
  };
  const tickOf = (over: object = {}) => bothPasses(createLedgerTick({ ...common, ...over }));
  return {
    tickWith: (extra: Record<string, unknown>, at?: Date) =>
      tickOf({
        registry: createRegistry([manifestWith(extra)]),
        ...(at === undefined ? {} : { clock: () => at }),
      }),
    sim,
    commits,
    registry,
    adapters,
    fetchFor,
    credentials: common.credentials,
    lease,
    providerId,
    queueName,
    reconcileQueue: `reconcile.${providerId}`,
    sweepNow: { [providerId]: { first_backoff_seconds: 0, unverified_horizon_days: 30 } },
    turn: () =>
      runTurn({ ...common, queue: queueName, owner: "owner-w", closing: new AbortController().signal }),
    tick: () => tickOf(),
    close: () => sim.close(),
  };
}
export type Env = Awaited<ReturnType<typeof makeEnv>>;

export interface ThreadPart {
  kind: "thread_reply" | "first_comment";
  text: string;
}
// A snapshot written before the rendered text existed has no `text` or `parts` in its resolved variants.
const SNAPSHOT = (
  channel: string,
  parts: readonly ThreadPart[] = [],
  rendered?: Rendered,
  stale = false,
) => ({
  version: 1,
  draft: {
    variants: [
      {
        channel_id: channel,
        locale: null,
        post_type: "text",
        text: "hello dispatch",
        parts,
        settings: {},
        media: [],
      },
    ],
  },
  resolved: {
    variants: [{ channel_id: channel, locale: null, settings: {}, ...rendered }],
    media: {},
    manifestDigest: stale ? { [channel]: "digest-of-an-older-manifest" } : {},
  },
});
export interface Rendered {
  text: string;
  parts: readonly { text: string }[];
}
export interface Plant {
  state?: string;
  effect?: string;
  reconcile?: true;
  horizonEndedAgo?: number;
  /** No frozen version: nothing to send. */
  unfrozen?: true;
  /** A frozen version whose snapshot holds no variant for the channel. */
  unreadable?: true;
  /** Held by a worker that is gone: the lease ended a second ago. */
  leased?: true;
  attempts?: number;
  reason?: string;
  waitSeconds?: number;
  host?: string;
  token?: string;
  noCredential?: true;
  /** A workspace made by `newWorkspace`; the environment's own when absent. */
  workspace?: string;
  /** A channel an earlier operation was planted on; a new one when absent. */
  channel?: string;
  /** An edit or delete of a post that was published: the variant is settled and holds this remote id. */
  action?: { kind: "edit" | "delete"; externalId: string; presence?: string };
  /** Inserted as admission does, with the ledger's triggers running; the state must be a first state. */
  admitted?: true;
  /** Follow-up parts of the frozen version. */
  parts?: readonly ThreadPart[];
  /** The text the frozen version carries as rendered for the provider, part by part. */
  rendered?: Rendered;
  /** The version was frozen under a manifest digest the live manifest no longer has. */
  staleDigest?: true;
}
const plantExtras = (o: Plant): Record<string, unknown> => ({
  ...(o.attempts === undefined ? {} : { attempt_count: o.attempts }),
  ...(o.reason === undefined ? {} : { reason_code: o.reason }),
  ...(o.waitSeconds === undefined ? {} : { next_attempt_at: new Date(Date.now() + o.waitSeconds * 1000) }),
  ...(o.leased
    ? { lease_owner: "dead", lease_expires_at: new Date(Date.now() - 1000), heartbeat_at: new Date() }
    : {}),
  ...(o.horizonEndedAgo === undefined
    ? {}
    : { unverified_until: new Date(Date.now() - o.horizonEndedAgo * 1000) }),
});
const plantVersion = async (o: Plant, post: string, channel: string): Promise<string> =>
  String(
    (
      await rows(
        `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
         VALUES ($1, $2, 1, 'scheduled', $3::jsonb, decode(repeat('ab', 32), 'hex'), $4) RETURNING id`,
        [
          o.workspace ?? state.ws,
          post,
          JSON.stringify(
            o.unreadable ? { version: 1 } : SNAPSHOT(channel, o.parts, o.rendered, o.staleDigest === true),
          ),
          randomUUID(),
        ],
      )
    )[0]?.id,
  );
async function plantChannel(providerId: string, o: Plant): Promise<{ id: string }> {
  if (o.channel !== undefined) return { id: o.channel };
  const account = `dispatch-${randomUUID().slice(0, 8)}`;
  if (o.noCredential) {
    const [channel] = await rows(
      `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name, connection_state)
       VALUES ($1, $3, 'profile', $2, $2, 'connected') RETURNING id`,
      [o.workspace ?? state.ws, account, providerId],
    );
    return { id: String(channel?.id) };
  }
  const id = await connectChannel(workerPool(), {
    workspace: o.workspace ?? state.ws,
    provider: providerId,
    account,
    ...(o.host === undefined ? {} : { host: o.host }),
    ...(o.token === undefined ? {} : { token: o.token }),
  });
  return { id };
}
export async function plant(
  e: Pick<Env, "providerId" | "queueName" | "reconcileQueue" | "lease">,
  o: Plant = {},
): Promise<string> {
  const ws = o.workspace ?? state.ws;
  const channel = await plantChannel(e.providerId, o);
  const [post] = await rows(
    "INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, 'user', $2, $3) RETURNING id",
    [ws, randomUUID(), o.action ? "published" : "scheduled"],
  );
  const version = await plantVersion(o, String(post?.id), String(channel?.id));
  const [variant] = await rows(
    `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, external_id, published_at, presence)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [
      ws,
      post?.id,
      channel?.id,
      o.action ? "settled" : "in_progress",
      o.action?.externalId ?? null,
      o.action ? new Date(Date.now() - 3_600_000) : null,
      o.action?.presence ?? "present",
    ],
  );
  const given: Record<string, unknown> = {
    workspace_id: ws,
    variant_id: variant?.id,
    channel_id: channel?.id,
    provider_id: e.providerId,
    queue: o.reconcile ? e.reconcileQueue : e.queueName,
    kind: o.action?.kind ?? "publish",
    state: o.state ?? "pending",
    effect: o.effect ?? "none",
    last_actor: "S",
    due_at: new Date(Date.now() - 120_000),
    next_attempt_at: new Date(Date.now() - 60_000),
    next_check_at: new Date(Date.now() - 60_000),
    lateness_deadline: new Date(Date.now() + 7_200_000),
    idempotency_marker: `dispatch-${randomUUID()}`,
    frozen_version_id: o.unfrozen ? null : version,
    frozen_snapshot_hash: o.unfrozen ? null : Buffer.alloc(32, 0xab),
    requested_by: randomUUID(),
    lease_seconds: e.lease,
    fencing_token: o.admitted ? 0 : 1,
    ...plantExtras(o),
  };
  return admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    // The post the action acts on was published by an operation of its own.
    if (o.action) await insertOperation(client, earlierPublish(given, o.action.externalId));
    if (o.admitted) await client.query("SET LOCAL session_replication_role = origin");
    const made = await insertOperation(client, given);
    await client.query("COMMIT");
    return made;
  });
}
// A scheduled post with a frozen version holding these follow-up parts, due a while ago: the tick admits its root.
export async function scheduleThread(
  e: Pick<Env, "providerId">,
  parts: readonly ThreadPart[],
): Promise<{ variant: string; post: string }> {
  const channel = await plantChannel(e.providerId, {});
  const [post] = await rows(
    "INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, 'user', $2, 'scheduled') RETURNING id",
    [state.ws, randomUUID()],
  );
  const version = await plantVersion({ parts }, String(post?.id), channel.id);
  const [variant] = await rows(
    `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, due_at, frozen_version_id)
     VALUES ($1, $2, $3, 'scheduled', now() - interval '2 minutes', $4) RETURNING id`,
    [state.ws, post?.id, channel.id, version],
  );
  return { variant: String(variant?.id), post: String(post?.id) };
}

// The request to remove a thread: the delete of its highest published part, as the request path will insert it.
export async function requestDelete(e: Pick<Env, "queueName">, variant: string): Promise<string> {
  const [top] = await rows(
    `SELECT * FROM app.operations WHERE variant_id = $1 AND kind = 'publish' AND state = 'published'
     ORDER BY part_index DESC LIMIT 1`,
    [variant],
  );
  const given: Fields = {
    workspace_id: top?.workspace_id,
    variant_id: variant,
    channel_id: top?.channel_id,
    provider_id: top?.provider_id,
    queue: e.queueName,
    kind: "delete",
    part_index: top?.part_index,
    state: "pending",
    last_actor: "S",
    due_at: new Date(Date.now() - 120_000),
    next_attempt_at: new Date(Date.now() - 60_000),
    lateness_deadline: new Date(Date.now() + 7_200_000),
    idempotency_marker: `request-${randomUUID()}`,
    frozen_version_id: top?.frozen_version_id,
    frozen_snapshot_hash: top?.frozen_snapshot_hash,
    requested_by: randomUUID(),
    lease_seconds: top?.lease_seconds,
  };
  return admin(async (client) => insertOperation(client, given));
}

type Fields = Record<string, unknown>;
const earlierPublish = (given: Fields, externalId: string): Fields => ({
  ...given,
  kind: "publish",
  state: "published",
  effect: "confirmed",
  fencing_token: 1,
  external_id: externalId,
  settled_at: new Date(),
  idempotency_marker: `dispatch-${randomUUID()}`,
  lease_owner: null,
  lease_expires_at: null,
  heartbeat_at: null,
});
async function insertOperation(
  client: Parameters<Parameters<typeof withAdminClient>[2]>[0],
  fields: Fields,
): Promise<string> {
  const names = Object.keys(fields);
  const made = await client.query(
    `INSERT INTO app.operations (${names.join(", ")}) VALUES (${names.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING id`,
    Object.values(fields),
  );
  return made.rows[0].id as string;
}
export const opOf = async (id: string) =>
  (
    await rows(
      `SELECT state, effect, queue, reason_code, fencing_token::int AS token, lease_owner, attempt_count,
         next_escalation_at IS NOT NULL AS escalated, unverified_until IS NOT NULL AS horizon,
         extract(epoch FROM unverified_until - clock_timestamp())::float8 AS horizon_in, heartbeat_at,
         (SELECT count(*)::int FROM app.operation_attempts a WHERE a.operation_id = o.id) AS attempts,
         (SELECT count(*)::int FROM app.operation_attempts a WHERE a.operation_id = o.id AND a.finished_at IS NULL) AS open,
         (SELECT count(*)::int FROM app.outbox x WHERE x.payload ->> 'operation_id' = o.id::text) AS events
       FROM app.operations o WHERE o.id = $1`,
      [id],
    )
  )[0] as Record<string, unknown>;
export const typesOf = async (id: string) =>
  (await rows("SELECT type FROM app.outbox WHERE payload ->> 'operation_id' = $1", [id])).map(
    (row) => row.type,
  );
export async function takeBack(id: string, providers: object = {}): Promise<void> {
  await rows(
    "UPDATE app.operations SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE id = $1",
    [id],
  );
  await ledger("SELECT app.sweep_expired_leases($1::jsonb)", [JSON.stringify(providers)]);
  // A claim taken back is due again within a minute; the test does not wait for it.
  await rows(
    "UPDATE app.operations SET next_attempt_at = clock_timestamp() WHERE id = $1 AND state = 'pending'",
    [id],
  );
}

// Commit attempts that ended before this turn: each with the class of its error and no effect.
export async function attemptedBefore(id: string, errors: readonly string[]): Promise<void> {
  for (const error of errors)
    await rows(
      `INSERT INTO app.operation_attempts (workspace_id, operation_id, attempt_no, step, fencing_token, finished_at,
         error_class, effect)
       SELECT o.workspace_id, o.id,
           (SELECT coalesce(max(a.attempt_no), 0) + 1 FROM app.operation_attempts a WHERE a.operation_id = o.id),
           'commit', 1, clock_timestamp(), $2, 'none' FROM app.operations o WHERE o.id = $1`,
      [id, error],
    );
  await rows("UPDATE app.operations SET attempt_count = $2 WHERE id = $1", [id, errors.length]);
}

export async function recover(e: Env, id: string): Promise<void> {
  for (let round = 0; round < 8; round++) {
    const at = String((await opOf(id)).state);
    if (at === "published") return;
    if (at === "pending") await e.turn();
    else {
      await rows("UPDATE app.operations SET next_check_at = now(), next_attempt_at = now() WHERE id = $1", [
        id,
      ]);
      await e.tick();
    }
  }
}

// A committing attempt that began `ago` seconds back and recorded the id the provider gave (none when null).
export const marked = (id: string, excerpt: string | null = null, ago = 30) =>
  rows(
    `INSERT INTO app.operation_attempts (workspace_id, operation_id, attempt_no, step, fencing_token,
       effect_started_at, effect, response_excerpt)
     VALUES ($1, $2, 1, 'commit', 1, now() - make_interval(secs => $3::float8), 'possible', $4)`,
    [state.ws, id, ago, excerpt],
  );
