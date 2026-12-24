import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";

const env = readTestEnv();
const RUNTIME_ROLES = ["shoutory_app", "shoutory_worker", "shoutory_auth", "shoutory_readonly"];

let db: TestDatabase;
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
});
afterAll(() => db.drop());

describe("the definers that change who an account belongs to", () => {
  it.each(["email_change", "admin_link"])("%s definers run only for the sign-in role", async (prefix) => {
    const found = await withAdminClient(env, db.name, (client) =>
      client.query(
        `SELECT p.proname, r.role
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace CROSS JOIN unnest($2::text[]) AS r (role)
          WHERE n.nspname = 'app' AND starts_with(p.proname, $1) AND p.prosecdef
            AND has_function_privilege(r.role, p.oid, 'EXECUTE')`,
        [prefix, RUNTIME_ROLES],
      ),
    );
    expect(found.rows.length).toBeGreaterThan(0);
    expect([...new Set(found.rows.map((row) => row.role as string))]).toEqual(["shoutory_auth"]);
  });
});

const DIGEST = "a".repeat(64);
const POLL_MS = 20;
const POLLS = 250;

// An account with a password and one change of its address waiting to be confirmed.
async function pendingAccount(tag: string): Promise<{ id: string; to: string }> {
  const [from, to] = [`${tag}-old@example.test`, `${tag}-new@example.test`];
  return withAdminClient(env, db.name, async (client) => {
    const made = await client.query(
      `INSERT INTO auth."user" (name, email, email_verified) VALUES ('Pending', $1, true) RETURNING id`,
      [from],
    );
    const id = made.rows[0].id as string;
    await client.query(
      `INSERT INTO auth.account (account_id, provider_id, user_id, password) VALUES ($1, 'credential', $2, 'one')`,
      [id, id],
    );
    await client.query(
      `INSERT INTO auth.verification (identifier, value, expires_at) VALUES ($1, $2, now() + interval '1 hour')`,
      [`email-change:${id}`, JSON.stringify({ digest: DIGEST, from, to, checked: [from, to] })],
    );
    return { id, to };
  });
}

// Resolves once the backend waits for another transaction's lock.
async function waitsForLock(pid: number): Promise<void> {
  await withAdminClient(env, db.name, async (client) => {
    for (let poll = 0; poll < POLLS; poll += 1) {
      const found = await client.query(
        "SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'",
        [pid],
      );
      if (found.rows.length > 0) return;
      await new Promise((done) => setTimeout(done, POLL_MS));
    }
    throw new Error("the backend never waited for a lock");
  });
}

const stateOf = (id: string) =>
  withAdminClient(env, db.name, async (client) => {
    const found = await client.query(
      `SELECT u.email, a.password,
         (SELECT count(*)::int FROM auth.verification v WHERE v.identifier = 'email-change:' || u.id::text) AS pending
       FROM auth."user" u JOIN auth.account a ON a.user_id = u.id WHERE u.id = $1`,
      [id],
    );
    return found.rows[0] as { email: string; password: string; pending: number };
  });

const CONFIRM = "SELECT old_email FROM app.email_change_confirm($1, $2, NULL, 'req', '\\x00'::bytea)";
const SET_PASSWORD = "UPDATE auth.account SET password = 'two' WHERE user_id = $1";
const pidOf = async (client: { query: (sql: string) => Promise<{ rows: { pid?: number }[] }> }) =>
  (await client.query("SELECT pg_backend_pid() AS pid")).rows[0]?.pid ?? 0;

describe("a confirmed email change and a password write of the same account at once", () => {
  async function both(tag: string) {
    const account = await pendingAccount(tag);
    const [writer, confirmer] = await Promise.all([db.pool("auth").connect(), db.pool("auth").connect()]);
    await Promise.all([writer.query("BEGIN"), confirmer.query("BEGIN")]);
    return { account, writer, confirmer };
  }

  it("both end when the password is written first, and the change is dropped", async () => {
    const { account, writer, confirmer } = await both("password-first");
    try {
      // The first lock the password write takes, held before the confirmation starts.
      await writer.query('SELECT 1 FROM auth."user" WHERE id = $1 FOR NO KEY UPDATE', [account.id]);
      const pid = await pidOf(confirmer);
      const confirmed = confirmer.query(CONFIRM, [account.id, DIGEST]);
      await waitsForLock(pid);
      await writer.query(SET_PASSWORD, [account.id]);
      await writer.query("COMMIT");
      expect((await confirmed).rows).toEqual([]);
      await confirmer.query("COMMIT");
    } finally {
      writer.release(true);
      confirmer.release(true);
    }
    expect(await stateOf(account.id)).toMatchObject({ password: "two", pending: 0 });
    expect((await stateOf(account.id)).email).not.toBe(account.to);
  });

  it("both end when the confirmation is first, and both changes stand", async () => {
    const { account, writer, confirmer } = await both("confirm-first");
    try {
      expect((await confirmer.query(CONFIRM, [account.id, DIGEST])).rows).toHaveLength(1);
      const pid = await pidOf(writer);
      const written = writer.query(SET_PASSWORD, [account.id]);
      await waitsForLock(pid);
      await confirmer.query("COMMIT");
      await written;
      await writer.query("COMMIT");
    } finally {
      writer.release(true);
      confirmer.release(true);
    }
    expect(await stateOf(account.id)).toEqual({ email: account.to, password: "two", pending: 0 });
  });
});
