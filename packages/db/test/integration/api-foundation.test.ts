import { randomUUID } from "node:crypto";
import type { Client, Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { withTenant } from "../../src/context/with-tenant.js";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";

const env = readTestEnv();

const [UA, UB, UADMIN, UOUT, UORG] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
const [OA, OB, WA, WB] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
const ROUTE = "/api/v1/workspaces/{workspace_id}/fixture/rows";
const STATE_SQLSTATE = { denied: "42501", refused: "22023" } as const;

let db: TestDatabase;
let app: Pool;
let auth: Pool;
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  app = db.pool("app");
  auth = db.pool("auth");
  await admin(async (a) => {
    for (const [id, name] of [
      [UA, "a"],
      [UB, "b"],
      [UADMIN, "admin"],
      [UOUT, "outside"],
      [UORG, "org-admin"],
    ] as const) {
      await a.query(`INSERT INTO auth."user" (id, name, email) VALUES ($1, $2, $3)`, [
        id,
        `api-${name}`,
        `api-${name}@example.test`,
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
      `INSERT INTO app.organization_members (organization_id, user_id, org_role)
         VALUES ($1, $2, 'owner'), ($1, $3, 'admin')`,
      [OA, UA, UORG],
    );
    await a.query(`INSERT INTO app.instance_admins (user_id, granted_by) VALUES ($1, NULL)`, [UADMIN]);
  });
}, 60_000);
afterAll(() => db.drop());

const write = (kind: string, principal: string, workspace: string | null, requestId: string, status = 200) =>
  app.query("SELECT app.api_log_write($1, $2, $3, $4, 'GET', $5, 12, $6)", [
    kind,
    principal,
    workspace,
    ROUTE,
    status,
    requestId,
  ]);
const ctxOf = (workspace: string, organization: string, user: string) =>
  ({
    organizationId: organization,
    workspaceIds: [workspace],
    writeWorkspaceId: workspace,
    principalKind: "user",
    principalId: user,
  }) as const;

// The user context a definer reads the caller from, set the way withTenant sets it, with no workspace.
async function asUser<T>(user: string | null, run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await app.connect();
  try {
    await client.query("BEGIN");
    if (user)
      await client.query(
        "SELECT set_config('app.principal_kind', 'user', true), set_config('app.principal_id', $1, true)",
        [user],
      );
    return await run(client);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}
const refusedWith = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    await run();
  } catch (error) {
    return (error as { code: string }).code;
  }
  return "accepted";
};

describe("api_log_write: what it records", () => {
  it("records a request of a member of the workspace, in the workspace table", async () => {
    await write("user", UA, WA, "req-log-member");
    const rows = await admin(
      async (a) =>
        (
          await a.query(
            "SELECT workspace_id, principal_id, route, status FROM app.api_request_log WHERE request_id = 'req-log-member'",
          )
        ).rows,
    );
    expect(rows).toEqual([{ workspace_id: WA, principal_id: UA, route: ROUTE, status: 200 }]);
  });

  it("records a request of an organization admin who holds no workspace role, and refuses them in another organization", async () => {
    await write("user", UORG, WA, "req-log-org-admin");
    expect(await refusedWith(() => write("user", UORG, WB, "req-log-org-other"))).toBe(STATE_SQLSTATE.denied);
    const rows = await admin(
      async (a) =>
        (
          await a.query(
            "SELECT request_id FROM app.api_request_log WHERE request_id IN ('req-log-org-admin', 'req-log-org-other')",
          )
        ).rows,
    );
    expect(rows).toEqual([{ request_id: "req-log-org-admin" }]);
  });

  it("refuses a forged row: a principal that is not in the workspace named, and a workspace that does not exist", async () => {
    expect(await refusedWith(() => write("user", UA, WB, "req-log-forged"))).toBe(STATE_SQLSTATE.denied);
    expect(await refusedWith(() => write("user", UOUT, WA, "req-log-outsider"))).toBe(STATE_SQLSTATE.denied);
    expect(await refusedWith(() => write("user", UA, randomUUID(), "req-log-nowhere"))).toBe(
      STATE_SQLSTATE.denied,
    );
    const forged = "request_id IN ('req-log-forged', 'req-log-outsider', 'req-log-nowhere')";
    const count = await admin(
      async (a) =>
        (
          await a.query(`SELECT (SELECT count(*) FROM app.api_request_log WHERE ${forged})::int
                           + (SELECT count(*) FROM app.api_request_log_instance WHERE ${forged})::int AS n`)
        ).rows[0].n,
    );
    expect(count).toBe(0);
  });
});

describe("api_log_write: access", () => {
  it.each([
    ["the workspace table", "app.api_request_log"],
    ["the instance table", "app.api_request_log_instance"],
  ])("cannot be bypassed by writing %s directly as the application role", async (_name, table) => {
    expect(
      await refusedWith(() =>
        app.query(
          `INSERT INTO ${table} (at, route, method, status, duration_ms, request_id) VALUES (now(), $1, 'GET', 200, 1, 'req-direct')`,
          [ROUTE],
        ),
      ),
    ).toBe(STATE_SQLSTATE.denied);
  });

  it("keeps a workspace's rows from a member of another workspace, and shows a member their own", async () => {
    await write("user", UB, WB, "req-log-b");
    const seenByB = await withTenant(
      app,
      ctxOf(WB, OB, UB),
      async (tx) => (await tx.query("SELECT request_id FROM app.api_request_log ORDER BY request_id")).rows,
    );
    expect(seenByB).toEqual([{ request_id: "req-log-b" }]);
    const seenByA = await withTenant(
      app,
      ctxOf(WA, OA, UA),
      async (tx) => (await tx.query("SELECT request_id FROM app.api_request_log ORDER BY request_id")).rows,
    );
    expect(seenByA).toEqual([{ request_id: "req-log-member" }, { request_id: "req-log-org-admin" }]);
  });
});

describe("api_log_write: rows with no workspace", () => {
  it("puts a request with no workspace in the instance table: a member never reads it, an instance admin does", async () => {
    await write("user", UA, null, "req-log-instance");
    expect(
      await withTenant(
        app,
        ctxOf(WA, OA, UA),
        async (tx) =>
          (await tx.query("SELECT 1 FROM app.api_request_log WHERE request_id = 'req-log-instance'"))
            .rowCount,
      ),
    ).toBe(0);
    expect(await refusedWith(() => app.query("SELECT * FROM app.api_request_log_instance"))).toBe(
      STATE_SQLSTATE.denied,
    );
    expect(
      await refusedWith(() => asUser(UA, (c) => c.query("SELECT * FROM app.api_log_instance_read(50)"))),
    ).toBe(STATE_SQLSTATE.denied);
    expect(
      await refusedWith(() => asUser(null, (c) => c.query("SELECT * FROM app.api_log_instance_read(50)"))),
    ).toBe(STATE_SQLSTATE.denied);
    const seen = await asUser(
      UADMIN,
      async (c) =>
        (
          await c.query(
            "SELECT request_id, route FROM app.api_log_instance_read(50) WHERE request_id = 'req-log-instance'",
          )
        ).rows,
    );
    expect(seen).toEqual([{ request_id: "req-log-instance", route: ROUTE }]);
  });
});

const HASH = Buffer.alloc(32, 7);
const OTHER_HASH = Buffer.alloc(32, 9);
const begin = (principal: string, workspace: string, key: string, hash = HASH) =>
  app.query("SELECT * FROM app.idem_begin($1, 'user', $2, $3, $4)", [workspace, principal, key, hash]);
const finish = (principal: string, workspace: string, key: string, hash = HASH) =>
  app.query("SELECT app.idem_finish($1, 'user', $2, $3, $4, 201, $5::jsonb, $6::jsonb)", [
    workspace,
    principal,
    key,
    hash,
    JSON.stringify({ data: { id: "created-1" } }),
    JSON.stringify({ post: "created-1" }),
  ]);
const stored = (key: string) =>
  admin(
    async (a) =>
      (
        await a.query(
          "SELECT state, response_status, response_body FROM app.idempotency_keys WHERE key = $1",
          [key],
        )
      ).rows,
  );

describe("idem_begin and idem_finish", () => {
  it("start a key, see the row they made, and answer the stored response to the same request", async () => {
    const key = "idem-floor-1";
    expect((await begin(UA, WA, key)).rows[0].outcome).toBe("started");
    expect(await stored(key)).toMatchObject([{ state: "in_flight" }]);
    expect((await begin(UA, WA, key)).rows[0].outcome).toBe("in_flight");
    await finish(UA, WA, key);
    expect(await stored(key)).toEqual([
      { state: "done", response_status: 201, response_body: { data: { id: "created-1" } } },
    ]);
    const replay = (await begin(UA, WA, key)).rows[0];
    expect(replay).toMatchObject({
      outcome: "replay",
      response_status: 201,
      response_body: { data: { id: "created-1" } },
    });
  });

  it("refuse the same key with another request, a principal outside the workspace, and a direct read of the table", async () => {
    const key = "idem-floor-2";
    await begin(UA, WA, key);
    expect((await begin(UA, WA, key, OTHER_HASH)).rows[0].outcome).toBe("mismatch");
    expect(await refusedWith(() => begin(UA, WB, key))).toBe(STATE_SQLSTATE.denied);
    expect(await refusedWith(() => finish(UB, WA, key))).toBe(STATE_SQLSTATE.denied);
    expect(await refusedWith(() => app.query("SELECT * FROM app.idempotency_keys"))).toBe(
      STATE_SQLSTATE.denied,
    );
  });

  // The key is rewound by hand: its lease ran out, or the key itself did.
  it.each([
    ["a lease that ran out, the same request", "in_flight_until", false, "started"],
    ["a lease that ran out, another request", "in_flight_until", true, "mismatch"],
    ["a key that expired, the same request", "expires_at", false, "started"],
    ["a key that expired, another request", "expires_at", true, "started"],
  ] as const)("start again or refuse by what ran out: %s", async (name, column, other, outcome) => {
    const key = `idem-expiry-${name.replaceAll(/\W+/g, "-")}`;
    await begin(UA, WA, key);
    await admin((a) =>
      a.query(
        `UPDATE app.idempotency_keys SET ${column} = clock_timestamp() - interval '1 second' WHERE key = $1`,
        [key],
      ),
    );
    expect((await begin(UA, WA, key, other ? OTHER_HASH : HASH)).rows[0].outcome).toBe(outcome);
  });

  it("keep one request key apart per workspace and per principal", async () => {
    const key = "idem-floor-3";
    expect((await begin(UA, WA, key)).rows[0].outcome).toBe("started");
    expect((await begin(UB, WB, key)).rows[0].outcome).toBe("started");
    expect(await stored(key)).toHaveLength(2);
  });
});

// Name, capacity and seconds of every limit the public API adds, from the limits table of the plan.
const NEW_LIMITS: [string, number, number][] = [
  ["api_key", 600, 60],
  ["api_user", 1200, 60],
  ["ip", 300, 60],
  ["api_validate", 60, 60],
  ["cimd_fetch_host", 10, 60],
  ["cimd_fetch_global", 100, 60],
  ["webhook_test", 10, 300],
];

describe("bucket_policy and the new scopes", () => {
  it.each(NEW_LIMITS)(
    "gives the sign-in role the limit of %s and lets the bucket take from it",
    async (scope, capacity, seconds) => {
      const policy = (await auth.query("SELECT * FROM app.bucket_policy($1)", [scope])).rows[0];
      expect(policy).toEqual({ capacity, refill_seconds: seconds });
      const key = randomUUID().replaceAll("-", "").repeat(2);
      const taken = (await app.query("SELECT * FROM app.bucket_take($1, $2, 1)", [key, scope])).rows[0];
      expect(taken).toMatchObject({ allowed: true, remaining: capacity - 1 });
    },
  );

  it("refuses a scope with no limit, and keeps the policy and the limits table closed to the application role", async () => {
    expect(await refusedWith(() => auth.query("SELECT * FROM app.bucket_policy('api_principal')"))).toBe(
      STATE_SQLSTATE.refused,
    );
    expect(await refusedWith(() => app.query("SELECT * FROM app.bucket_policy('api_user')"))).toBe(
      STATE_SQLSTATE.denied,
    );
    expect(await refusedWith(() => app.query("SELECT * FROM app.bucket_limits('api_user')"))).toBe(
      STATE_SQLSTATE.denied,
    );
  });
});
