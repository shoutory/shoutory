import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
  withDatabase,
} from "../../src/testing/template.js";
import { seedMembers, WA } from "../support/members-seed.js";

const env = readTestEnv();

let db: TestDatabase;
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await admin(seedMembers);
});
afterAll(() => db.drop());
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);
const rows = (sql: string, params?: unknown[]) => admin(async (a) => (await a.query(sql, params)).rows);
const worker = () => db.pool("worker");
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// A claim reads below the cluster-wide transaction horizon; wait (without claiming) until a seeded row is under it.
async function belowHorizon(): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    const [row] = await rows(
      "SELECT count(*) FILTER (WHERE xid >= pg_snapshot_xmin(pg_current_snapshot()))::int AS above FROM app.outbox",
    );
    if (row?.above === 0) return;
    await wait(20);
  }
  throw new Error("an older transaction still holds the visibility horizon");
}

const sealedMail = (n: number) =>
  `INSERT INTO app.email_outbox (id, recipient, template, locale, vars, link_ciphertext, link_iv, link_auth_tag,
     link_wrap_iv, link_wrap_tag, link_wrapped_dek, link_key_id, link_format_version, link_generation, link_digest)
   VALUES ('${id(n)}', 'claims-${n}@example.test', 'verify_email', 'en', '{}', '\\x01', '\\x02', '\\x03', '\\x04',
     '\\x05', '\\x06', 'k1', 1, 0, '${"d".repeat(64)}')`;

describe("outbox mark identity", () => {
  it("outbox_claim hands out created_at as microsecond text and outbox_mark matches it exactly", async () => {
    await rows("DELETE FROM app.outbox");
    await rows(`INSERT INTO app.outbox (id, type) VALUES ('${id(1)}', 'claims.event')`);
    await belowHorizon();
    const claimed = (await worker().query("SELECT * FROM app.outbox_claim(1)")).rows[0];
    expect(claimed?.created_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);
    const oneMicrosecondOff = String(claimed?.created_at).replace(
      /(\d)Z$/,
      (_m, d) => `${(Number(d) + 1) % 10}Z`,
    );
    const mark = (at: string) =>
      worker().query("SELECT app.outbox_mark($1, $2, 1) AS won", [claimed?.id, at]);
    expect((await mark(oneMicrosecondOff)).rows[0]).toEqual({ won: false });
    expect((await mark(claimed?.created_at)).rows[0]).toEqual({ won: true });
  });
});

describe("mail lease", () => {
  it("email_outbox has a partial index on claimed_until for sending rows", async () => {
    const found = await rows(
      `SELECT indexdef FROM pg_indexes WHERE schemaname = 'app' AND tablename = 'email_outbox'
         AND indexdef ~ 'claimed_until' AND indexdef ~ 'sending'`,
    );
    expect(found).toHaveLength(1);
  });

  it("a lapsed mail on its fifth attempt becomes failed with its sealed link NULL instead of being reclaimed", async () => {
    await rows("DELETE FROM app.email_outbox");
    await admin((a) => a.query(sealedMail(1)));
    await rows(
      "UPDATE app.email_outbox SET state = 'sending', attempts = 5, claimed_until = now() - interval '1 second'",
    );
    expect((await worker().query("SELECT * FROM app.email_outbox_claim(10)")).rows).toEqual([]);
    expect(
      await rows("SELECT state, link_ciphertext IS NOT NULL AS sealed, link_digest FROM app.email_outbox"),
    ).toEqual([{ state: "failed", sealed: false, link_digest: "d".repeat(64) }]);
  });
});

describe("purge limits", () => {
  it("a window purge deletes at most 5000 rows per call and counts them", async () => {
    await rows(
      `INSERT INTO app.rate_buckets (scope, key, tokens, refilled_at)
       SELECT 'login_ip', md5(g::text) || md5(g::text), 60, now() - interval '40 days' FROM generate_series(1, 5001) g`,
    );
    const purge = async () =>
      (await worker().query("SELECT removed FROM app.purge_expired('app.rate_buckets')")).rows[0]?.removed;
    expect(await purge()).toBe("5000");
    expect(await purge()).toBe("1");
    expect(await purge()).toBe("0");
  });

  // purge_expired ends retention, erase_subject deletes the person an erasure names, instance_user_suspend ends that
  // person's sessions, oauth_app_delete removes a third-party app a workspace registered, and oauth_tokens_end deletes
  // only the tokens of one person with one app, and only while that person has no live grant of it. admin_link_spend
  // ends the sessions of the account a link recovers, and email_change_confirm removes the pending change, the mailed
  // links of the old address and the other sessions. After a restore of an older copy, restore_revoke_access ends every
  // session and mailed link, restore_access_account, restore_access_handover and restore_access_suspend end what a
  // changed account could sign in with, and restore_access_key removes an app's registration again. account_handover ends
  // every way in of an account nobody had confirmed, and choose_password_confirm spends the link that asked for it.
  // session_end and sessions_end_user end sessions for the worker, which has no right on that schema.
  // second_factor_end is the operator's command: one named person's factor, sessions and waiting sign-ins.
  // purge_workspace_apps removes the apps a workspace registered once its 30 days after a deletion request are over.
  // No other definer-owned function may delete from an auth table.
  it("only the named definer-owned functions delete from an auth table", async () => {
    const found = await rows(
      `SELECT proname FROM pg_proc WHERE pronamespace = 'app'::regnamespace
         AND pg_get_userbyid(proowner) = 'shoutory_definer' AND prosrc ~* 'delete\\s+from\\s+(auth\\.|%)'
       ORDER BY proname`,
    );
    expect(found).toEqual([
      { proname: "account_handover" },
      { proname: "admin_link_spend" },
      { proname: "choose_password_confirm" },
      { proname: "email_change_confirm" },
      { proname: "erase_subject" },
      { proname: "instance_user_suspend" },
      { proname: "oauth_app_delete" },
      { proname: "oauth_tokens_end" },
      { proname: "purge_expired" },
      { proname: "purge_workspace_apps" },
      { proname: "restore_access_account" },
      { proname: "restore_access_handover" },
      { proname: "restore_access_key" },
      { proname: "restore_access_suspend" },
      { proname: "restore_revoke_access" },
      { proname: "second_factor_end" },
      { proname: "session_end" },
      { proname: "sessions_end_user" },
    ]);
  });
});

const mail = (n: number) => `claims-u${n}@example.test`;
const VIEWER = "(SELECT r.id FROM app.roles r WHERE r.key = 'viewer' AND r.workspace_id IS NULL)";
const ORGANIZATION = `(SELECT organization_id FROM app.workspaces WHERE id = '${WA}')`;
const unconfirmed = (n: number) =>
  `INSERT INTO auth."user" (id, name, email, email_verified, created_at)
     VALUES ('${id(n)}', 'claims-u${n}', '${mail(n)}', false, now() - interval '8 days')`;
const invitation = (n: number, email: string, by: number, extra = "", values = "") =>
  `INSERT INTO app.invitations (workspace_id, email, role_id, token_hash, expires_at, invited_by${extra})
     VALUES ('${WA}', '${email}', ${VIEWER}, sha256('claims-inv-${n}'::bytea), now() + interval '1 day',
       '${id(by)}'${values})`;
const orgInvitation = (n: number, email: string, by: number, extra = "", values = "") =>
  `INSERT INTO app.organization_invitations (organization_id, email, org_role, token_hash, expires_at,
       invited_by${extra})
     VALUES (${ORGANIZATION}, '${email}', 'member', sha256('claims-org-${n}'::bytea),
       now() + interval '1 day', '${id(by)}'${values})`;
const accepted = (by: number) => [", accepted_at, accepted_by", `, now(), '${id(by)}'`] as const;

// Accounts 81 to 91, each with one thing of its own standing or ended.
const LEFTOVERS = [
  `INSERT INTO app.workspace_members (workspace_id, user_id, role_id) VALUES ('${WA}', '${id(81)}', ${VIEWER})`,
  invitation(82, "claims-inv@example.test", 82),
  `INSERT INTO app.user_profiles (user_id, joined_by_link_at) VALUES ('${id(84)}', now())`,
  orgInvitation(85, "claims-used@example.test", 82, ...accepted(85)),
  orgInvitation(86, "claims-open@example.test", 86),
  invitation(87, mail(87), 82),
  orgInvitation(88, mail(88), 82),
  invitation(89, "claims-taken@example.test", 82, ...accepted(89)),
  invitation(90, mail(90), 82, ", revoked_at", ", now()"),
  orgInvitation(91, mail(91), 82),
  `UPDATE app.organization_invitations SET expires_at = now() - interval '1 minute' WHERE email = '${mail(91)}'`,
];

describe("an account nobody confirmed past its window", () => {
  it("is kept while something of the person stands, and only then", async () => {
    await admin(async (a) => {
      for (let n = 81; n <= 91; n++) await a.query(unconfirmed(n));
      for (const statement of LEFTOVERS) await a.query(statement);
    });
    await worker().query("SELECT app.purge_expired('auth.user_unverified')");
    const left = await rows(`SELECT name FROM auth."user" WHERE name LIKE 'claims-u%' ORDER BY name`);
    expect(left.map((row) => row.name)).toEqual([81, 82, 84, 85, 86, 87, 88, 89].map((n) => `claims-u${n}`));
  });
});

describe("audit chain head", () => {
  const today = new Date().toISOString().slice(0, 10);
  const check = async () =>
    (await db.pool("owner").query("SELECT id FROM app.audit_chain_check($1::date)", [today])).rows.map(
      (row) => row.id as string,
    );
  const setHead = (hash: string) =>
    rows("UPDATE app.audit_heads SET head_hash = $1 WHERE day = $2::date", [Buffer.from(hash, "hex"), today]);

  it("compares the day's last hash with its head: a changed head or a removed last row is reported, another day's head is not", async () => {
    for (const n of [1, 2, 3]) {
      await db
        .pool("auth")
        .query("SELECT app.audit_insert_instance('auth.sign_in', 'user', $1, 'req-1', NULL, '{}')", [
          `head-${n}`,
        ]);
    }
    const chain = await rows(
      "SELECT id, tableoid::regclass::text AS leaf, encode(hash, 'hex') AS hash FROM app.audit_logs ORDER BY at, id",
    );
    expect(await check()).toEqual([]);
    await setHead("11".repeat(32));
    expect(await check()).toEqual([chain[2]?.id]);
    await setHead(String(chain[2]?.hash));
    await admin(async (a) => {
      await a.query(`ALTER TABLE ${chain[2]?.leaf} DISABLE TRIGGER audit_logs_immutable`);
      await a.query("DELETE FROM app.audit_logs WHERE id = $1", [chain[2]?.id]);
      await a.query(`ALTER TABLE ${chain[2]?.leaf} ENABLE ALWAYS TRIGGER audit_logs_immutable`);
    });
    expect(await check()).toEqual([chain[1]?.id]);
    await rows("UPDATE app.audit_heads SET day = day - 1");
    expect(await check()).toEqual([]);
  });
});

// The leaf is named by the database's own day, the one ensure_partitions reads, and the function runs first: the
// template was built earlier, so after midnight it does not hold the day three ahead of today yet.
const leafThreeDaysAhead = async () =>
  (await rows("SELECT to_char((clock_timestamp() AT TIME ZONE 'UTC')::date + 3, 'YYYYMMDD') AS name"))[0]
    ?.name;

describe("partition safety", () => {
  const day = (ago: number) => new Date((Math.floor(Date.now() / 864e5) - ago) * 864e5).toISOString();
  const oldLeaf = async (name: string, ago: number, undispatched: boolean) =>
    admin(async (a) => {
      await a.query("SET ROLE shoutory_definer");
      await a.query(
        `CREATE TABLE app.${name} PARTITION OF app.outbox FOR VALUES FROM ('${day(ago + 1)}') TO ('${day(ago)}')`,
      );
      await a.query("RESET ROLE");
      await a.query(
        `INSERT INTO app.outbox (id, created_at, type, payload, dispatched_at)
         VALUES ($1, '${day(ago + 1)}', 'claims.old', '{}', ${undispatched ? "NULL" : "now()"})`,
        [id(ago)],
      );
    });
  const purge = async () =>
    (await worker().query("SELECT removed, skipped FROM app.purge_expired('outbox')")).rows[0];

  it("an old outbox leaf that still holds an undispatched row is kept and named; a dispatched one is dropped", async () => {
    await oldLeaf("outbox_claims_old", 20, true);
    const first = await purge();
    expect(first).toEqual({ removed: "0", skipped: ["app.outbox_claims_old"] });
    expect(await rows("SELECT to_regclass('app.outbox_claims_old')::text AS leaf")).toEqual([
      { leaf: "app.outbox_claims_old" },
    ]);
    await rows("UPDATE app.outbox SET dispatched_at = now() WHERE dispatched_at IS NULL");
    expect(await purge()).toEqual({ removed: "1", skipped: [] });
    expect(await rows("SELECT to_regclass('app.outbox_claims_old') AS leaf")).toEqual([{ leaf: null }]);
  });

  // Another session holding the parent makes each partition statement wait; the run gives up after 2 s (the next
  // daily run retries) instead of queueing behind it and blocking every later query on the table.
  async function whileOutboxLocked(call: string): Promise<void> {
    const holder = new Client({ connectionString: withDatabase(env.adminUrl, db.name) });
    await holder.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("LOCK TABLE app.outbox IN ACCESS EXCLUSIVE MODE");
      await expect(worker().query(call)).rejects.toMatchObject({ code: "55P03" });
    } finally {
      await holder.query("ROLLBACK");
      await holder.end();
    }
  }

  it("ensure_partitions gives up with lock_timeout when the outbox is locked and the next run succeeds", async () => {
    await worker().query("SELECT app.ensure_partitions()");
    await rows(`DROP TABLE app.outbox_${await leafThreeDaysAhead()}`);
    await whileOutboxLocked("SELECT app.ensure_partitions()");
    expect((await worker().query("SELECT app.ensure_partitions() AS made")).rows[0]).toEqual({ made: 1 });
  });

  it("the partition branch of purge_expired gives up with lock_timeout when the outbox is locked", async () => {
    await oldLeaf("outbox_claims_gone", 30, false);
    await whileOutboxLocked("SELECT * FROM app.purge_expired('outbox')");
    expect(await purge()).toEqual({ removed: "1", skipped: [] });
  });
});
