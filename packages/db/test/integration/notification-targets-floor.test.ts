import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { approvalDb } from "../support/approval-db.js";
import { freshWorkspace, seat } from "../support/approval-seed.js";
import { asUser, U } from "../support/members-seed.js";

// Tenant isolation of the new tables and what the application role may do with them: the preferences, digest runs,
// targets and deliveries of one workspace are invisible to another and to a user with no workspace; a member reads only
// their own preferences; the sealed columns of a target are outside the application role's column privileges; and
// every write goes through a definer.
const t = approvalDb();

const SEALED = [
  "secret_format_version",
  "secret_key_id",
  "secret_iv",
  "secret_ciphertext",
  "secret_auth_tag",
  "secret_wrap_iv",
  "secret_wrap_tag",
  "secret_wrapped_dek",
] as const;
const READABLE =
  "id, workspace_id, kind, name, event_groups, consecutive_failures, failing_since, last_error_code";

async function memberOf(ws: string, user: string): Promise<string> {
  const found = await t.rows(
    "SELECT id FROM app.workspace_members WHERE workspace_id = $1 AND user_id = $2",
    [ws, user],
  );
  return found[0]?.id as string;
}

async function plantTarget(ws: string): Promise<string> {
  const id = randomUUID();
  await t.admin((client) =>
    client.query(
      `INSERT INTO app.notification_targets (id, workspace_id, kind, name, event_groups, secret_format_version,
         secret_key_id, secret_iv, secret_ciphertext, secret_auth_tag, secret_wrap_iv, secret_wrap_tag,
         secret_wrapped_dek)
       VALUES ($1, $2, 'slack', 'Floor target', ARRAY['post_failed'], 1, 'floor-key', '\\x00', '\\x01', '\\x02',
         '\\x03', '\\x04', '\\x05')`,
      [id, ws],
    ),
  );
  return id;
}

async function plantPreference(ws: string, user: string, group = "post_failed"): Promise<void> {
  const member = await memberOf(ws, user);
  await t.admin((client) =>
    client.query(
      `INSERT INTO app.notification_preferences (workspace_id, member_id, event_type, channel, enabled)
       VALUES ($1, $2, $3, 'email', false)`,
      [ws, member, group],
    ),
  );
}

async function plantDelivery(ws: string, target: string): Promise<void> {
  await t.admin((client) =>
    client.query(
      `INSERT INTO app.notification_deliveries (workspace_id, target_id, source_outbox_id, kind, subject_id, level, state)
       VALUES ($1, $2, $3, 'operation_failed', $4, 'failed', 'pending')`,
      [ws, target, randomUUID(), randomUUID()],
    ),
  );
}

async function plantRun(ws: string, user: string): Promise<void> {
  const member = await memberOf(ws, user);
  await t.admin((client) =>
    client.query(
      `INSERT INTO app.digest_runs (workspace_id, member_id, period_start, period_end, snapshot)
       VALUES ($1, $2, now() - interval '1 day', now(), pg_current_snapshot())`,
      [ws, member],
    ),
  );
}

async function world() {
  const [a, b] = await t.admin(async (client) => [
    await freshWorkspace(client),
    await freshWorkspace(client),
  ]);
  const ws = a as string;
  const target = await plantTarget(ws);
  await plantPreference(ws, U.editor);
  await plantPreference(ws, U.approver);
  await plantDelivery(ws, target);
  await plantRun(ws, U.editor);
  return { ws, other: b as string, target };
}

const TABLES = ["notification_preferences", "notification_targets", "notification_deliveries", "digest_runs"];
const countOf = async (ctx: Parameters<typeof t.exec>[0], table: string) =>
  (await t.exec(ctx, `SELECT count(*)::int AS n FROM app.${table}`)).rows[0]?.n;

describe("the preferences, digest runs, targets and deliveries of a workspace", () => {
  it.each(TABLES)(
    "%s: its own member sees them, another workspace's member and a user with none see nothing",
    async (table) => {
      const w = await world();
      // The preferences planted are the editor's and the approver's, and a member sees only their own.
      const owner = table === "notification_preferences" ? U.editor : U.admin;
      const mine = (await countOf(seat(owner, w.ws), table)) as number;
      expect(mine).toBeGreaterThan(0);
      expect(await countOf(seat(U.admin, w.other), table)).toBe(0);
      expect(await countOf(asUser(U.admin), table)).toBe(0);
    },
  );

  it("a member reads only their own preferences, an Admin included", async () => {
    const w = await world();
    const seen = async (user: string) =>
      (await t.exec(seat(user, w.ws), "SELECT member_id FROM app.notification_preferences")).rows.map(
        (row) => row.member_id,
      );
    expect(await seen(U.editor)).toEqual([await memberOf(w.ws, U.editor)]);
    expect(await seen(U.approver)).toEqual([await memberOf(w.ws, U.approver)]);
    expect(await seen(U.admin)).toEqual([]);
  });
});

describe("the sealed columns of a target", () => {
  it("the application role reads the rest of a target of its workspace", async () => {
    const w = await world();
    const answer = await t.exec(seat(U.admin, w.ws), `SELECT ${READABLE} FROM app.notification_targets`);
    expect([answer.error, answer.rows.map((row) => row.id)]).toEqual([undefined, [w.target]]);
  });

  it.each([...SEALED, "*"])("the application role is refused %s, the worker too", async (column) => {
    const w = await world();
    const sql = `SELECT ${column === "*" ? "*" : column} FROM app.notification_targets`;
    const refused = await Promise.all([
      t.exec(seat(U.admin, w.ws), sql),
      t.exec(
        { principalKind: "job", principalId: randomUUID(), jobPurpose: "notification_delivery" },
        sql,
        [],
        "worker",
      ),
    ]);
    expect(refused.map((answer) => answer.error?.code)).toEqual(["42501", "42501"]);
  });
});

describe("every write goes through a definer", () => {
  it.each([
    [
      "a preference insert",
      (ws: string, member: string) =>
        `INSERT INTO app.notification_preferences (workspace_id, member_id, event_type, channel, enabled) VALUES ('${ws}', '${member}', 'post_failed', 'in_app', false)`,
    ],
    ["a preference update", () => "UPDATE app.notification_preferences SET enabled = true"],
    [
      "a target insert",
      (ws: string) =>
        `INSERT INTO app.notification_targets (workspace_id, kind, name, event_groups) VALUES ('${ws}', 'slack', 'x', ARRAY[]::text[])`,
    ],
    ["a target update", () => "UPDATE app.notification_targets SET name = 'renamed'"],
    ["a target delete", () => "DELETE FROM app.notification_targets"],
    ["a delivery update", () => "UPDATE app.notification_deliveries SET state = 'sent'"],
    [
      "a digest run insert",
      (ws: string, member: string) =>
        `INSERT INTO app.digest_runs (workspace_id, member_id, period_start, period_end, snapshot) VALUES ('${ws}', '${member}', now(), now(), pg_current_snapshot())`,
    ],
  ])("%s as the application role is refused and changes nothing", async (_name, statement) => {
    const w = await world();
    const member = await memberOf(w.ws, U.admin);
    const answer = await t.exec(seat(U.admin, w.ws), statement(w.ws, member));
    expect(answer.error?.code).toBe("42501");
    const name = (await t.rows("SELECT name FROM app.notification_targets WHERE id = $1", [w.target]))[0]
      ?.name;
    expect(name).toBe("Floor target");
  });
});
