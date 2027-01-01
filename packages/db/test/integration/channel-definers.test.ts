import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { type TenantCtx, withTenant } from "../../src/context/with-tenant.js";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";
import { asUser, attempt, commitAs, seedMembers, U, WA, WB } from "../support/members-seed.js";

const env = readTestEnv();

// The seeded workspace is that of the members fixture: U.owner and U.admin manage channels; U.editor, U.approver
// and U.viewer do not; U.outsider is no member.
let db: TestDatabase;
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);

async function plant(workspace: string, state: string): Promise<string> {
  const id = randomUUID();
  await admin((client) =>
    client.query(
      `INSERT INTO app.channels (id, workspace_id, provider_id, account_kind, provider_account_id, display_name,
         connection_state, state_reason)
       VALUES ($1::uuid, $2, 'fixture-oauth', 'profile', $1::text, 'definer channel', $3::text,
         CASE WHEN $3::text = 'disabled' THEN 'admin_disabled' END)`,
      [id, workspace, state],
    ),
  );
  return id;
}
const stateOf = (id: string) =>
  admin(
    async (client) =>
      (await client.query("SELECT connection_state, state_reason FROM app.channels WHERE id = $1", [id]))
        .rows[0],
  );
const auditOf = (id: string) =>
  admin(
    async (client) =>
      (
        await client.query(
          "SELECT action, resource_kind, actor_kind, actor_ref FROM app.audit_logs WHERE resource_id = $1",
          [id],
        )
      ).rows,
  );

const DISABLE = "SELECT app.channel_disable($1, $2, 'req-channel', NULL)";
const ENABLE = "SELECT app.channel_enable($1, $2, 'req-channel', NULL)";

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await admin((client) => seedMembers(client));
});
afterAll(() => db.drop());

const SET = "SELECT app.channel_picture_set($1, $2, $3) AS dropped";
const READ = "SELECT * FROM app.channel_picture_read($1, $2)";
const job = (workspace: string): TenantCtx => ({
  principalKind: "job",
  principalId: randomUUID(),
  workspaceIds: [workspace],
});
const keyIn = (workspace: string, channel: string) =>
  `ws/${workspace}/channels/${channel}/${randomUUID()}.webp`;
const keyOf = (id: string) =>
  admin(
    async (client) =>
      (await client.query("SELECT picture_key FROM app.channels WHERE id = $1", [id])).rows[0]?.picture_key,
  );
const call = (ctx: TenantCtx, sql: string, params: unknown[]) =>
  withTenant(db.pool("worker"), ctx, async (tx) => (await tx.query(sql, params)).rows[0]);

describe("channel_picture_read and channel_picture_set", () => {
  it("keeps a picture for a job of the channel's workspace and answers the one it replaces", async () => {
    const id = await plant(WA, "connected");
    const [first, second] = [keyIn(WA, id), keyIn(WA, id)];
    expect(await call(job(WA), SET, [WA, id, first])).toEqual({ dropped: null });
    expect(await call(job(WA), SET, [WA, id, second])).toEqual({ dropped: first });
    expect(await call(job(WA), READ, [WA, id])).toMatchObject({ picture_key: second });
    expect(await call(job(WA), SET, [WA, id, null])).toEqual({ dropped: second });
    expect(await keyOf(id)).toBeNull();
  });

  it("refuses a person, another workspace's job and a key of another channel", async () => {
    const id = await plant(WA, "connected");
    const other = await plant(WB, "connected");
    const refused: [TenantCtx, string, unknown[]][] = [
      [asUser(U.admin), SET, [WA, id, keyIn(WA, id)]],
      [asUser(U.admin), READ, [WA, id]],
      [job(WB), SET, [WA, id, keyIn(WA, id)]],
      [job(WB), READ, [WA, id]],
      [job(WA), SET, [WA, id, keyIn(WB, other)]],
      [job(WA), SET, [WA, id, keyIn(WA, other)]],
    ];
    for (const [ctx, sql, params] of refused) {
      const { error } = await attempt(db.pool("app"), ctx, sql, params);
      expect((error as { code?: string } | undefined)?.code).toMatch(/^(42501|22023)$/);
    }
    // A job of one workspace is answered nothing of another's channel, named under its own.
    expect(await call(job(WB), READ, [WB, id])).toBeUndefined();
    expect(await keyOf(id)).toBeNull();
  });

  it("keeps none for an archived workspace: the new object is answered back", async () => {
    const id = await plant(WB, "connected");
    const key = keyIn(WB, id);
    const archive = (at: string) =>
      admin((client) => client.query(`UPDATE app.workspaces SET archived_at = ${at} WHERE id = $1`, [WB]));
    await archive("now()");
    const answered = await call(job(WB), SET, [WB, id, key]).finally(() => archive("NULL"));
    expect(answered).toEqual({ dropped: key });
    expect(await keyOf(id)).toBeNull();
  });
});

describe("channel_disable and channel_enable", () => {
  it.each(["connected", "needs_reconnect", "disconnected", "revoked_by_provider"])(
    "an admin disables a %s channel: state disabled, reason admin_disabled, one audit row",
    async (state) => {
      const id = await plant(WA, state);
      await commitAs(db.pool("app"), U.admin, DISABLE, [WA, id]);
      expect(await stateOf(id)).toEqual({ connection_state: "disabled", state_reason: "admin_disabled" });
      expect(await auditOf(id)).toEqual([
        { action: "channel.disabled", resource_kind: "channel", actor_kind: "user", actor_ref: U.admin },
      ]);
    },
  );

  it("disabling a disabled channel is refused with SH409 and leaves one audit row, not two", async () => {
    const id = await plant(WA, "connected");
    await commitAs(db.pool("app"), U.owner, DISABLE, [WA, id]);
    const again = await attempt(db.pool("app"), asUser(U.owner), DISABLE, [WA, id]);
    expect(again.error).toMatchObject({ code: "SH409" });
    expect(await auditOf(id)).toHaveLength(1);
  });

  it("enable restores a disabled channel to needs_reconnect, never connected, and audits it", async () => {
    const id = await plant(WA, "disabled");
    await commitAs(db.pool("app"), U.admin, ENABLE, [WA, id]);
    const after = await stateOf(id);
    expect(after.connection_state).toBe("needs_reconnect");
    expect(after.state_reason).not.toBe("admin_disabled");
    expect((await auditOf(id)).map((row) => row.action)).toEqual(["channel.enabled"]);
  });
});

describe("channel_enable and who may call the definers", () => {
  it.each(["connected", "needs_reconnect", "disconnected", "revoked_by_provider"])(
    "enabling a %s channel is refused with SH409 and changes nothing",
    async (state) => {
      const id = await plant(WA, state);
      const run = await attempt(db.pool("app"), asUser(U.admin), ENABLE, [WA, id]);
      expect(run.error).toMatchObject({ code: "SH409" });
      expect((await stateOf(id)).connection_state).toBe(state);
      expect(await auditOf(id)).toEqual([]);
    },
  );

  it.each(["editor", "approver", "viewer"] as const)(
    "a %s lacks channels.manage: SH403 on both definers, state and audit untouched",
    async (role) => {
      const live = await plant(WA, "connected");
      const off = await plant(WA, "disabled");
      const calls = [
        await attempt(db.pool("app"), asUser(U[role]), DISABLE, [WA, live]),
        await attempt(db.pool("app"), asUser(U[role]), ENABLE, [WA, off]),
      ];
      expect(calls.map((run) => (run.error as { code?: string }).code)).toEqual(["SH403", "SH403"]);
      expect((await stateOf(live)).connection_state).toBe("connected");
      expect((await stateOf(off)).connection_state).toBe("disabled");
      expect([...(await auditOf(live)), ...(await auditOf(off))]).toEqual([]);
    },
  );

  // A caller outside the workspace, a channel of another workspace and a missing channel all get the one answer.
  it("an outsider, a foreign channel and a missing channel are all refused with the same 42501 message", async () => {
    const mine = await plant(WA, "connected");
    const foreign = await plant(WB, "connected");
    const runs = await Promise.all([
      attempt(db.pool("app"), asUser(U.outsider), DISABLE, [WA, mine]),
      attempt(db.pool("app"), asUser(U.admin), DISABLE, [WA, foreign]),
      attempt(db.pool("app"), asUser(U.admin), DISABLE, [WA, randomUUID()]),
      attempt(db.pool("app"), asUser(U.bOwner), DISABLE, [WA, mine]),
    ]);
    const errors = runs.map((run) => run.error as { code?: string; message?: string });
    expect(errors.map((error) => error.code)).toEqual(Array(4).fill("42501"));
    expect(new Set(errors.map((error) => error.message)).size).toBe(1);
    expect((await stateOf(mine)).connection_state).toBe("connected");
    expect((await stateOf(foreign)).connection_state).toBe("connected");
  });
});

describe("channel_rename", () => {
  const RENAME = "SELECT app.channel_rename($1, $2, 'Main')";
  const nicknameOf = (id: string) =>
    admin(
      async (client) => (await client.query("SELECT nickname FROM app.channels WHERE id = $1", [id])).rows[0],
    );

  it.each([
    ["owner", U.owner],
    ["admin", U.admin],
  ])("sets the nickname of its own workspace's channel for the %s", async (_role, user) => {
    const id = await plant(WA, "connected");
    await commitAs(db.pool("app"), user, RENAME, [WA, id]);
    expect(await nicknameOf(id)).toEqual({ nickname: "Main" });
  });

  it.each([
    ["an editor", U.editor, "SH403"],
    ["a viewer", U.viewer, "SH403"],
    ["an outsider", U.outsider, "42501"],
  ])("refuses %s and leaves the nickname unset", async (_who, user, code) => {
    const id = await plant(WA, "connected");
    const run = await attempt(db.pool("app"), asUser(user), RENAME, [WA, id]);
    expect(run.error).toMatchObject({ code });
    expect(await nicknameOf(id)).toEqual({ nickname: null });
  });

  it("refuses a channel of another workspace even for an admin of this one", async () => {
    const foreign = await plant(WB, "connected");
    const run = await attempt(db.pool("app"), asUser(U.admin), RENAME, [WA, foreign]);
    expect(run.error).toMatchObject({ code: "42501" });
    expect(await nicknameOf(foreign)).toEqual({ nickname: null });
  });
});
