import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";

const env = readTestEnv();

async function seed(auth: Pool, id: string, name: string, sessions: string[]): Promise<void> {
  await auth.query(`INSERT INTO auth."user" (id, name, email) VALUES ($1, $2, $2 || '@example.test')`, [
    id,
    name,
  ]);
  await auth.query(
    `INSERT INTO auth.session (id, user_id, token, expires_at)
     SELECT s, $1, 'step-up-session-' || s, now() + interval '1 day' FROM unnest($2::uuid[]) AS s`,
    [id, sessions],
  );
}

// Time moves by editing `at` as the superuser: nothing sleeps.
describe("step_up_record and step_up_read", () => {
  let db: TestDatabase;
  let auth: Pool;
  const user = randomUUID();
  const [sessionA, sessionB, sessionC] = [randomUUID(), randomUUID(), randomUUID()];
  const other = { user: randomUUID(), session: randomUUID() };
  beforeAll(async () => {
    db = await cloneTemplate(env, inject("shoutoryTemplate"));
    auth = db.pool("auth");
    await seed(auth, user, "step-up-1", [sessionA, sessionB, sessionC]);
    await seed(auth, other.user, "step-up-2", [other.session]);
  });
  afterAll(() => db.drop());

  const record = (session: string, method: string) =>
    auth.query("SELECT app.step_up_record($1, $2, $3)", [session, user, method]);
  const read = async (session: string, who = user) =>
    (await auth.query("SELECT method FROM app.step_up_read($1, $2)", [session, who])).rows;
  const shift = (minutes: number, session: string) =>
    withAdminClient(env, db.name, (admin) =>
      admin.query(
        "UPDATE app.session_step_ups SET at = at - make_interval(mins => $1) WHERE session_id = $2",
        [minutes, session],
      ),
    );

  it("returns the newest record of that session only", async () => {
    await record(sessionA, "password");
    await shift(5, sessionA);
    await record(sessionA, "totp");
    await record(sessionB, "password");
    expect(await read(sessionA)).toEqual([{ method: "totp" }]);
    expect(await read(sessionB)).toEqual([{ method: "password" }]);
    expect(await read(sessionC)).toEqual([]);
  });

  it("returns nothing for another user's id with the right session id", async () => {
    await record(sessionB, "password");
    expect(await read(sessionB)).toEqual([{ method: "password" }]);
    expect(await read(sessionB, randomUUID())).toEqual([]);
  });

  it("refuses to record a session of another person", async () => {
    await expect(record(other.session, "password")).rejects.toMatchObject({ code: "42501" });
    expect(await read(other.session)).toEqual([]);
  });

  it("returns nothing once the newest record is older than 10 minutes", async () => {
    await record(sessionC, "totp");
    await shift(9, sessionC);
    expect(await read(sessionC)).toEqual([{ method: "totp" }]);
    await shift(2, sessionC);
    expect(await read(sessionC)).toEqual([]);
  });
});
