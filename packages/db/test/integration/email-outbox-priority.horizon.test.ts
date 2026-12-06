import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";

// The mail claim orders by priority and then by due time, and a mail has its own number of attempts. A file that calls
// the claim runs alone with the horizon files.
const env = readTestEnv();
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;

let db: TestDatabase;
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
});
afterAll(() => db.drop());
const pool = (role: Parameters<TestDatabase["pool"]>[0]): Pool => db.pool(role);
const admin = <T>(run: Parameters<typeof withAdminClient<T>>[2]) => withAdminClient(env, db.name, run);

const enqueue = (n: number, priority: number, attempts: number) =>
  pool("auth").query(
    `SELECT app.email_outbox_enqueue(id => $1, workspace_id => NULL, recipient => 'priority-1@example.test',
       template => 'verify_email', locale => 'en', vars => '{}'::jsonb, link_ciphertext => NULL, link_iv => NULL,
       link_auth_tag => NULL, link_wrap_iv => NULL, link_wrap_tag => NULL, link_wrapped_dek => NULL,
       link_key_id => NULL, link_format_version => NULL, link_digest => NULL, priority => $2, max_attempts => $3)`,
    [id(n), priority, attempts],
  );
const due = (n: number, at: string) =>
  admin((client) =>
    client.query("UPDATE app.email_outbox SET next_attempt_at = $2 WHERE id = $1", [id(n), at]),
  );
const claim = (lim: number) => pool("worker").query("SELECT id FROM app.email_outbox_claim($1)", [lim]);

describe("email_outbox: claim order and attempts", () => {
  beforeEach(() => admin((client) => client.query("DELETE FROM app.email_outbox")));

  it("the claim takes the lower priority number first and then the mail due first", async () => {
    await enqueue(1, 5, 3);
    await enqueue(2, 0, 5);
    await enqueue(3, 0, 5);
    await due(1, "2020-01-01T00:00:00Z");
    await due(2, "2020-01-02T00:00:00Z");
    await due(3, "2020-01-01T12:00:00Z");
    expect((await claim(10)).rows.map((row) => row.id)).toEqual([id(3), id(2), id(1)]);
  });

  it("a mail of 3 attempts ends failed at the third, and one of 5 is still pending then", async () => {
    await enqueue(1, 5, 3);
    await enqueue(2, 0, 5);
    for (let attempt = 1; attempt <= 3; attempt++) {
      await admin((client) =>
        client.query("UPDATE app.email_outbox SET next_attempt_at = clock_timestamp() - interval '1 second'"),
      );
      await claim(10);
      for (const n of [1, 2])
        await pool("worker").query("SELECT app.email_outbox_mark($1, $2, false)", [id(n), attempt]);
    }
    const states = await admin((client) =>
      client.query("SELECT id, state FROM app.email_outbox ORDER BY id"),
    );
    expect(states.rows).toEqual([
      { id: id(1), state: "failed" },
      { id: id(2), state: "pending" },
    ]);
  });
});
