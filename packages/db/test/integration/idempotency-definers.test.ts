import { randomUUID } from "node:crypto";
import type { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { withTenant } from "../../src/context/with-tenant.js";
import { SESSION_OPTIONS } from "../../src/pool.js";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";

const env = readTestEnv();

const [UA, UB, UOUT] = [randomUUID(), randomUUID(), randomUUID()];
const [OA, OB, WA, WB] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
const DENIED = "42501";
const HASH = Buffer.alloc(32, 7);
const OTHER_HASH = Buffer.alloc(32, 9);
const BODY = { data: { id: "created-1" } };

let db: TestDatabase;
let app: Pool;
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);

type Ctx = Parameters<typeof withTenant>[1];
const user = (id: string): Ctx => ({ principalKind: "user", principalId: id });
const apiKey = (id: string): Ctx => ({ principalKind: "service", serviceKind: "api_key", principalId: id });

// The caller of a definer is the tenant context of its transaction: no call names a principal.
const query = <T>(ctx: Ctx, sql: string, values: unknown[]) =>
  withTenant(app, ctx, async (tx) => (await tx.query(sql, values)).rows as T[]);

interface Began {
  outcome: string;
  holder: string | null;
  response_status: number | null;
  response_body: unknown;
}
const begin = async (ctx: Ctx, workspace: string, key: string, hash = HASH): Promise<Began> =>
  (await query<Began>(ctx, "SELECT * FROM app.idem_begin($1, $2, $3)", [workspace, key, hash]))[0] as Began;
const finish = (ctx: Ctx, workspace: string, key: string, holder: string | null, hash = HASH) =>
  query(ctx, "SELECT app.idem_finish($1, $2, $3, $4, 201, $5::jsonb)", [
    workspace,
    key,
    hash,
    holder,
    JSON.stringify(BODY),
  ]);
const release = (ctx: Ctx, workspace: string, key: string, holder: string | null) =>
  query(ctx, "SELECT app.idem_release($1, $2, $3)", [workspace, key, holder]);

const refusedWith = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    await run();
  } catch (error) {
    return (error as { code: string }).code;
  }
  return "accepted";
};
const rowOf = (key: string) =>
  admin(
    async (a) =>
      (
        await a.query(
          "SELECT workspace_id, principal_kind, principal_id, state, response_status FROM app.idempotency_keys WHERE key = $1 ORDER BY workspace_id, principal_id",
          [key],
        )
      ).rows,
  );
const expireLease = (key: string) =>
  admin((a) =>
    a.query(
      "UPDATE app.idempotency_keys SET in_flight_until = clock_timestamp() - interval '1 second' WHERE key = $1",
      [key],
    ),
  );

async function mintKey(creator: string, workspace: string, organization: string): Promise<string> {
  const letters = randomUUID().replaceAll("-", "").toUpperCase().slice(0, 16);
  const permissions = await admin(
    async (a) =>
      (await a.query("SELECT app.api_key_scope_permissions(ARRAY['posts:create']) AS held")).rows[0]
        .held as string[],
  );
  const [made] = await query<{ id: string }>(
    user(creator),
    `SELECT app.create_api_key(organization_id => $1, name => 'idempotency definers', scopes => ARRAY['posts:create'],
       permissions => $4, workspace_ids => ARRAY[$2]::uuid[],
       expires_at => NULL, never_expires_reason => NULL, public_id => $3, secret_hmac => decode(repeat('0a', 32), 'hex'),
       request_id => 'req-idem-definers', ip_hmac => decode(repeat('01', 32), 'hex')) AS id`,
    [organization, workspace, letters, permissions],
  );
  return (made as { id: string }).id;
}

let keyA: string;
let keyA2: string;
let keyB: string;

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  app = db.pool("app");
  await admin(async (a) => {
    for (const [id, name] of [
      [UA, "a"],
      [UB, "b"],
      [UOUT, "outside"],
    ] as const) {
      await a.query(`INSERT INTO auth."user" (id, name, email) VALUES ($1, $2, $3)`, [
        id,
        `idem-${name}`,
        `idem-${name}@example.test`,
      ]);
    }
    await a.query(
      `INSERT INTO app.organizations (id, name, slug, type) VALUES ($1, 'org-a', 'org-a', 'team'), ($2, 'org-b', 'org-b', 'team')`,
      [OA, OB],
    );
    await a.query(
      `INSERT INTO app.workspaces (id, organization_id, name, slug) VALUES ($1, $3, 'ws-a', 'ws-a'), ($2, $4, 'ws-b', 'ws-b')`,
      [WA, WB, OA, OB],
    );
    await a.query(
      `INSERT INTO app.workspace_members (workspace_id, user_id, role_id, status)
         SELECT m.ws::uuid, m.u::uuid, r.id, 'active' FROM (VALUES ($1, $2, 'owner'), ($3, $4, 'owner')) AS m (ws, u, k)
         JOIN app.roles r ON r.key = m.k AND r.workspace_id IS NULL`,
      [WA, UA, WB, UB],
    );
    await a.query(
      `INSERT INTO app.organization_members (organization_id, user_id, org_role) VALUES ($1, $2, 'owner'), ($3, $4, 'owner')`,
      [OA, UA, OB, UB],
    );
  });
  keyA = await mintKey(UA, WA, OA);
  keyA2 = await mintKey(UA, WA, OA);
  keyB = await mintKey(UB, WB, OB);
}, 90_000);
afterAll(() => db.drop());

describe("the principal comes from the tenant context", () => {
  it("serves a user and an API key, each under its own row, and keeps the same key text apart", async () => {
    const key = "idem-principal-1";
    expect((await begin(user(UA), WA, key)).outcome).toBe("started");
    expect((await begin(apiKey(keyA), WA, key)).outcome).toBe("started");
    expect((await begin(apiKey(keyA2), WA, key)).outcome).toBe("started");
    const rows = await rowOf(key);
    expect(rows.map((r) => [r.principal_kind, r.principal_id]).sort()).toEqual(
      [
        ["user", UA],
        ["service", keyA],
        ["service", keyA2],
      ].sort(),
    );
  });

  it("refuses a member of another workspace, a key whose list lacks the workspace, and a context with no principal", async () => {
    const key = "idem-principal-2";
    expect(await refusedWith(() => begin(user(UB), WA, key))).toBe(DENIED);
    expect(await refusedWith(() => begin(user(UOUT), WA, key))).toBe(DENIED);
    expect(await refusedWith(() => begin(apiKey(keyB), WA, key))).toBe(DENIED);
    expect(await refusedWith(() => begin({}, WA, key))).toBe(DENIED);
    expect(await rowOf(key)).toEqual([]);
  });

  it("has no parameter to name a principal: a caller outside the workspace cannot borrow a member's id", async () => {
    expect(
      await refusedWith(() =>
        query(user(UOUT), "SELECT * FROM app.idem_begin($1, 'user', $2, 'idem-principal-3', $3)", [
          WA,
          UA,
          HASH,
        ]),
      ),
    ).not.toBe("accepted");
    expect(await rowOf("idem-principal-3")).toEqual([]);
  });
});

describe("the holder token fences a key", () => {
  it("refuses the finish of a holder whose lease was taken over, and answers the new holder's result to a repeat", async () => {
    const key = "idem-fence-1";
    const first = await begin(user(UA), WA, key);
    expect(first.holder).toEqual(expect.any(String));
    await expireLease(key);
    const second = await begin(user(UA), WA, key);
    expect(second.outcome).toBe("started");
    expect(second.holder).not.toBe(first.holder);

    expect(await refusedWith(() => finish(user(UA), WA, key, first.holder))).not.toBe("accepted");
    expect(await rowOf(key)).toMatchObject([{ state: "in_flight", response_status: null }]);

    await finish(user(UA), WA, key, second.holder);
    expect(await begin(user(UA), WA, key)).toMatchObject({
      outcome: "replay",
      response_status: 201,
      response_body: BODY,
    });
  });

  it("changes nothing when a stale holder releases: the key taken over stays held", async () => {
    const key = "idem-fence-2";
    const first = await begin(user(UA), WA, key);
    await expireLease(key);
    const second = await begin(user(UA), WA, key);
    await release(user(UA), WA, key, first.holder);
    expect((await begin(user(UA), WA, key)).outcome).toBe("in_flight");
    expect(await rowOf(key)).toMatchObject([{ state: "in_flight" }]);
    await release(user(UA), WA, key, second.holder);
    expect((await begin(user(UA), WA, key)).outcome).toBe("started");
  });

  it("changes nothing for a finish or a release that names no holder or another key's holder", async () => {
    const key = "idem-fence-3";
    const other = await begin(user(UA), WA, "idem-fence-3-other");
    const held = await begin(user(UA), WA, key);
    for (const holder of [null, randomUUID(), other.holder]) {
      expect(await refusedWith(() => finish(user(UA), WA, key, holder))).not.toBe("accepted");
      await release(user(UA), WA, key, holder);
    }
    expect(await rowOf(key)).toMatchObject([{ state: "in_flight" }]);
    await finish(user(UA), WA, key, held.holder);
    expect(await rowOf(key)).toMatchObject([{ state: "done", response_status: 201 }]);
  });
});

describe("a key is released or taken over", () => {
  it("frees the key when the holder releases it, so a retry starts fresh", async () => {
    const key = "idem-release-1";
    const held = await begin(user(UA), WA, key);
    await release(user(UA), WA, key, held.holder);
    expect(await rowOf(key)).toEqual([]);
    expect((await begin(user(UA), WA, key, OTHER_HASH)).outcome).toBe("started");
  });

  it("never lets a release undo a stored answer", async () => {
    const key = "idem-release-2";
    const held = await begin(user(UA), WA, key);
    await finish(user(UA), WA, key, held.holder);
    await release(user(UA), WA, key, held.holder);
    expect((await begin(user(UA), WA, key)).outcome).toBe("replay");
  });

  it("lets exactly one of two concurrent repeats take over a key whose lease ran out", async () => {
    const key = "idem-fence-4";
    await begin(user(UA), WA, key);
    await expireLease(key);
    const [one, two] = await Promise.all([begin(user(UA), WA, key), begin(user(UA), WA, key)]);
    expect([one.outcome, two.outcome].sort()).toEqual(["in_flight", "started"]);
    expect(await rowOf(key)).toHaveLength(1);
  });
});

describe("what ran out", () => {
  // The key is rewound by hand: its lease ran out, or the key itself did.
  it.each([
    ["a lease that ran out, the same request", "in_flight_until", false, "started"],
    ["a lease that ran out, another request", "in_flight_until", true, "mismatch"],
    ["a key that expired, the same request", "expires_at", false, "started"],
    ["a key that expired, another request", "expires_at", true, "started"],
  ] as const)("starts again or refuses: %s", async (name, column, other, outcome) => {
    const key = `idem-expiry-${name.replaceAll(/\W+/g, "-")}`;
    await begin(user(UA), WA, key);
    await admin((a) =>
      a.query(
        `UPDATE app.idempotency_keys SET ${column} = clock_timestamp() - interval '1 second' WHERE key = $1`,
        [key],
      ),
    );
    expect((await begin(user(UA), WA, key, other ? OTHER_HASH : HASH)).outcome).toBe(outcome);
  });

  it.each([
    ["a content name", "fb:window-1", 10],
    ["a client key", "idem-window-1", 24 * 60],
  ])("keeps %s for its window", async (_name, key, minutes) => {
    await begin(user(UA), WA, key);
    const [kept] = await admin(
      async (a) =>
        (
          await a.query(
            "SELECT round(extract(epoch FROM expires_at - clock_timestamp()) / 60)::int AS left FROM app.idempotency_keys WHERE key = $1",
            [key],
          )
        ).rows,
    );
    expect(kept.left).toBe(minutes);
  });

  it("gives one principal's content name no hold on another's, and starts it again once it has ended", async () => {
    const key = "fb:apart-1";
    expect((await begin(user(UA), WA, key)).outcome).toBe("started");
    expect((await begin(apiKey(keyA), WA, key)).outcome).toBe("started");
    await admin((a) =>
      a.query(
        "UPDATE app.idempotency_keys SET expires_at = clock_timestamp() - interval '1 second' WHERE key = $1",
        [key],
      ),
    );
    expect((await begin(user(UA), WA, key, OTHER_HASH)).outcome).toBe("started");
  });

  it("answers a repeat of a started key in flight, and another request mismatch", async () => {
    const key = "idem-flight-1";
    await begin(user(UA), WA, key);
    expect((await begin(user(UA), WA, key)).outcome).toBe("in_flight");
    expect((await begin(user(UA), WA, key, OTHER_HASH)).outcome).toBe("mismatch");
  });
});

describe("keys of different tenants", () => {
  it("run apart per workspace, and a principal outside the workspace cannot read or finish another's key", async () => {
    const key = "idem-tenants-1";
    const mine = await begin(user(UA), WA, key);
    expect((await begin(user(UB), WB, key)).outcome).toBe("started");
    expect(await refusedWith(() => finish(user(UB), WA, key, mine.holder))).toBe(DENIED);
    expect(await refusedWith(() => release(user(UB), WA, key, mine.holder))).toBe(DENIED);
    expect(
      await refusedWith(() =>
        withTenant(app, user(UA), (tx) => tx.query("SELECT * FROM app.idempotency_keys")),
      ),
    ).toBe(DENIED);
    expect((await rowOf(key)).map((r) => r.state)).toEqual(["in_flight", "in_flight"]);
  });
});

describe("the lease", () => {
  it("is longer than the statement and idle-in-transaction bounds a holder can run under", async () => {
    const seconds = (name: string) =>
      Number(new RegExp(`${name}=(\\d+)`).exec(SESSION_OPTIONS)?.[1] ?? Number.NaN) / 1000;
    const key = "idem-lease-1";
    await begin(user(UA), WA, key);
    const lease = await admin(
      async (a) =>
        (
          await a.query(
            "SELECT extract(epoch FROM in_flight_until - clock_timestamp())::float AS s FROM app.idempotency_keys WHERE key = $1",
            [key],
          )
        ).rows[0].s as number,
    );
    expect(Math.ceil(lease)).toBeGreaterThan(seconds("statement_timeout"));
    expect(Math.ceil(lease)).toBeGreaterThan(seconds("idle_in_transaction_session_timeout"));
  });
});

describe("what a stored answer keeps", () => {
  const finishWith = (
    key: string,
    holder: string | null,
    status: number | null,
    headers: object,
    body: unknown,
  ) =>
    query(user(UA), "SELECT app.idem_finish($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)", [
      WA,
      key,
      HASH,
      holder,
      status,
      JSON.stringify(body),
      JSON.stringify(headers),
    ]);

  it("replays the ETag, Location and Content-Type of the first answer", async () => {
    const key = "idem-headers-1";
    const held = await begin(user(UA), WA, key);
    const headers = { etag: '"v1"', location: "/api/v1/things/1", "content-type": "application/json" };
    await finishWith(key, held.holder, 201, headers, BODY);
    expect(await begin(user(UA), WA, key)).toMatchObject({ outcome: "replay", response_headers: headers });
  });

  it("refuses a header the replay may not carry, and an answer over 64 KiB counting its headers", async () => {
    const held = await begin(user(UA), WA, "idem-headers-2");
    const refuse = (headers: object, body: unknown) =>
      refusedWith(() => finishWith("idem-headers-2", held.holder, 201, headers, body));
    expect(await refuse({ "set-cookie": "a=b" }, BODY)).toBe("23514");
    expect(await refuse({ etag: "e".repeat(200) }, { data: "x".repeat(65_536 - 100) })).toBe("23514");
    expect(await rowOf("idem-headers-2")).toMatchObject([{ state: "in_flight" }]);
  });

  it("answers consumed, never the body, to a repeat of a key whose answer was not kept", async () => {
    const key = "idem-consumed-1";
    const held = await begin(user(UA), WA, key);
    await finishWith(key, held.holder, null, {}, null);
    expect(await begin(user(UA), WA, key)).toMatchObject({ outcome: "consumed", response_body: null });
  });
});
