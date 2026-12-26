import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";
import { openTx } from "../support/race.js";

const env = readTestEnv();

// Time moves by editing `refilled_at` as the superuser: nothing sleeps.
let counter = 1;
const fresh = (): string => (counter++).toString(16).padStart(64, "0");

interface Answer {
  allowed: boolean;
  remaining: number;
  retry_after_seconds: number;
}

interface Buckets {
  take: (key: string, scope: string, cost?: number) => Promise<Answer>;
  rows: (key: string) => Promise<number>;
  ago: (key: string, scope: string, seconds: number) => Promise<unknown>;
  client: () => Promise<PoolClient>;
}

function useBuckets(): Buckets {
  let db: TestDatabase;
  let auth: Pool;
  beforeAll(async () => {
    db = await cloneTemplate(env, inject("shoutoryTemplate"));
    auth = db.pool("auth");
  });
  afterAll(() => db.drop());
  return {
    client: () => auth.connect(),
    take: async (key, scope, cost = 1) =>
      (await auth.query("SELECT * FROM app.bucket_take($1, $2, $3)", [key, scope, cost])).rows[0],
    // The table is the definers' alone, so the count is read as the superuser.
    rows: (key) =>
      withAdminClient(
        env,
        db.name,
        async (admin) =>
          (await admin.query("SELECT count(*)::int AS n FROM app.rate_buckets WHERE key = $1", [key])).rows[0]
            .n,
      ),
    ago: (key, scope, seconds) =>
      withAdminClient(env, db.name, (admin) =>
        admin.query(
          "UPDATE app.rate_buckets SET refilled_at = refilled_at - make_interval(secs => $3) WHERE key = $1 AND scope = $2",
          [key, scope, seconds],
        ),
      ),
  };
}

describe("bucket_take: spending, refilling and refunding", () => {
  const b = useBuckets();

  it.each([
    ["login_account", 100],
    ["login_ip", 60],
    ["verification_resend", 5],
    ["two_factor", 10],
    ["password_reset", 5],
    ["totp_code", 1],
    ["link_confirm", 20],
  ])("%s starts with its capacity of %i and spends one token per take", async (scope, capacity) => {
    expect(await b.take(fresh(), scope)).toEqual({
      allowed: true,
      remaining: capacity - 1,
      retry_after_seconds: 0,
    });
  });
});

// The expected wait is the scope's refill span divided by its capacity.
describe("bucket_take: the connect scopes and every earlier limit", () => {
  const b = useBuckets();
  const LIMITS: [scope: string, capacity: number, secondsPerToken: number][] = [
    ["verification_resend", 5, 720],
    ["two_factor", 10, 90],
    ["password_reset", 5, 720],
    ["totp_code", 1, 90],
    ["link_confirm", 20, 45],
    ["invite", 20, 180],
    ["invite_accept", 10, 90],
    ["invite_peek", 60, 15],
    ["unsubscribe", 20, 45],
    ["tenant_create", 10, 8640],
    ["connect_start", 10, 60],
    ["connect_callback", 20, 30],
    ["magic_link_send_email", 5, 720],
    ["magic_link_send_ip", 20, 180],
    ["magic_link_guess_ip", 10, 90],
  ];
  it.each(LIMITS)("%s holds %i tokens and refills one per %i seconds", async (scope, capacity, seconds) => {
    const key = fresh();
    for (let i = 0; i < capacity; i++) expect((await b.take(key, scope)).allowed).toBe(true);
    const refused = await b.take(key, scope);
    expect(refused.allowed).toBe(false);
    expect(refused.retry_after_seconds).toBeGreaterThanOrEqual(seconds - 1);
    expect(refused.retry_after_seconds).toBeLessThanOrEqual(seconds);
  });
});

describe("bucket_take: the refill clock", () => {
  const b = useBuckets();

  it("refuses at empty with the retry delay and refills with time", async () => {
    const key = fresh();
    expect((await b.take(key, "totp_code")).allowed).toBe(true);
    const refused = await b.take(key, "totp_code");
    expect(refused).toMatchObject({ allowed: false, remaining: 0 });
    expect(refused.retry_after_seconds).toBeGreaterThanOrEqual(89);
    expect(refused.retry_after_seconds).toBeLessThanOrEqual(90);
    await b.ago(key, "totp_code", 45);
    expect((await b.take(key, "totp_code")).allowed).toBe(false);
    await b.ago(key, "totp_code", 45);
    expect((await b.take(key, "totp_code")).allowed).toBe(true);
  });

  it("a refilled_at in the future never lengthens the wait past the scope's span", async () => {
    const key = fresh();
    await b.take(key, "totp_code");
    await b.ago(key, "totp_code", -3600);
    const answer = await b.take(key, "totp_code");
    expect(answer.allowed).toBe(false);
    expect(answer.retry_after_seconds).toBeLessThanOrEqual(90);
  });
});

describe("bucket_take: refunds and scopes", () => {
  const b = useBuckets();

  it("a refund restores tokens up to the capacity and no further", async () => {
    const key = fresh();
    for (let spent = 0; spent < 3; spent++) await b.take(key, "link_confirm");
    expect(await b.take(key, "link_confirm", -2)).toMatchObject({ allowed: true, remaining: 19 });
    expect(await b.take(key, "link_confirm", -20)).toMatchObject({ allowed: true, remaining: 20 });
  });

  it("a refund on a key with no bucket writes nothing and answers a full bucket", async () => {
    const key = fresh();
    expect(await b.take(key, "login_account", -1)).toEqual({
      allowed: true,
      remaining: 100,
      retry_after_seconds: 0,
    });
    expect(await b.rows(key)).toBe(0);
  });

  it("one key under two scopes is two buckets", async () => {
    const key = fresh();
    expect(await b.take(key, "login_ip")).toMatchObject({ remaining: 59 });
    expect(await b.take(key, "link_confirm")).toMatchObject({ remaining: 19 });
    expect(await b.take(key, "link_confirm")).toMatchObject({ remaining: 18 });
    expect(await b.take(key, "login_ip")).toMatchObject({ remaining: 58 });
    expect(await b.rows(key)).toBe(2);
  });
});

// Two connections race for the last token of a bucket that is already refilled: exactly one is allowed. The first
// holds its update uncommitted, so the second must wait for the row lock and then see the spent token.
describe("bucket_take race", () => {
  const b = useBuckets();

  it("two concurrent calls on a bucket of one token allow exactly one", async () => {
    const key = fresh();
    await b.take(key, "totp_code");
    await b.ago(key, "totp_code", 90);
    const one = await b.client();
    const two = await b.client();
    let clean = false;
    try {
      await one.query("BEGIN");
      const first = (await one.query("SELECT * FROM app.bucket_take($1, 'totp_code', 1)", [key])).rows[0];
      const pending = two.query("SELECT * FROM app.bucket_take($1, 'totp_code', 1)", [key]);
      pending.catch(() => undefined);
      await delay(300);
      await one.query("COMMIT");
      expect([first.allowed, (await pending).rows[0].allowed]).toEqual([true, false]);
      clean = true;
    } finally {
      one.release(!clean);
      two.release(!clean);
    }
  });
});

// An update that changes an indexed column writes every index again and leaves a dead row that its page keeps.
describe("bucket_take: what a take writes", () => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await cloneTemplate(env, inject("shoutoryTemplate"));
  });
  afterAll(() => db.drop());
  const TAKES = 5;
  const ledger: TenantCtx = { principalKind: "job", principalId: randomUUID(), jobPurpose: "ledger" };

  it.each([
    ["bucket_take", "auth", null, "SELECT app.bucket_take($1, 'link_confirm')"],
    ["bucket_take_scoped", "worker", ledger, "SELECT app.bucket_take_scoped($1, 'account', 10, 60)"],
  ] as const)("every update %s makes is heap-only", async (_name, pool, ctx, sql) => {
    const key = fresh();
    const client = await openTx(db.pool(pool), ctx);
    try {
      for (let take = 0; take < TAKES; take++) await client.query(sql, [key]);
      const counted = await client.query(
        `SELECT n_tup_upd::int AS updated, n_tup_hot_upd::int AS heap_only FROM pg_stat_xact_user_tables
         WHERE schemaname = 'app' AND relname = 'rate_buckets'`,
      );
      expect(counted.rows).toEqual([{ updated: TAKES, heap_only: TAKES }]);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});

describe("bucket_take refusals", () => {
  const b = useBuckets();

  it.each([
    ["an unknown scope", fresh(), "nope", 1],
    ["a raw email instead of a digest", "someone@example.test", "login_account", 1],
    ["an upper-case digest", `A${"0".repeat(63)}`, "login_account", 1],
    ["a digest one character short", "0".repeat(63), "login_account", 1],
    ["a cost of zero", fresh(), "link_confirm", 0],
    ["a cost above one", fresh(), "link_confirm", 2],
    ["a refund beyond the capacity", fresh(), "link_confirm", -21],
  ])("refuses %s", async (_title, key, scope, cost) => {
    await expect(b.take(key, scope, cost)).rejects.toMatchObject({ code: "22023" });
    expect(await b.rows(key)).toBe(0);
  });
});
