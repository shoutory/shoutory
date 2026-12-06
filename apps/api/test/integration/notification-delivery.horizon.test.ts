import { createHash, randomUUID } from "node:crypto";
import { withSystem } from "@shoutory/db/context/system";
import { cloneTemplate, readTestEnv, type TestDatabase, withAdminClient } from "@shoutory/db/testing";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { notificationHandlers } from "../../src/jobs/notifications.js";
import { createOutboxRelay } from "../../src/jobs/outbox-relay.js";
import { createLogger } from "../../src/logging/logger.js";
import { seedWorkspace } from "../support/ledger-seed.js";

// A chat target gets one delivery for each event, whoever the members told by it are: an outbox row the relay runs again
// after it lost it, a scan notice that runs again, and an event that tells no member at all each leave exactly one row
// for each target that receives the event's group, and none for a target that does not or one of another workspace.
const env = readTestEnv();
let db: TestDatabase;
let ws = "";
let otherWs = "";
const people = { editor: "", admin: "" };
const targets = { failures: "", missed: "", access: "", foreign: "" };
const logger = createLogger({ secrets: [], stream: { write: () => undefined } });
const admin = <T>(run: Parameters<typeof withAdminClient<T>>[2]) => withAdminClient(env, db.name, run);
const rows = (sql: string, params: unknown[] = []) =>
  admin(async (client) => (await client.query(sql, params)).rows);
type Client = Parameters<Parameters<typeof admin>[0]>[0];

async function plantMember(client: Client, role: string): Promise<string> {
  const id = randomUUID();
  await client.query('INSERT INTO auth."user" (id, name, email, email_verified) VALUES ($1, $2, $3, true)', [
    id,
    `delivery-${role}`,
    `${id}@example.test`,
  ]);
  await client.query(
    `INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
     VALUES ($1, $2, (SELECT r.id FROM app.roles r WHERE r.workspace_id IS NULL AND r.key = $3))`,
    [ws, id, role],
  );
  return id;
}

async function plantTarget(client: Client, workspace: string, groups: string[]): Promise<string> {
  const id = randomUUID();
  await client.query(
    `INSERT INTO app.notification_targets (id, workspace_id, kind, name, event_groups, secret_format_version,
       secret_key_id, secret_iv, secret_ciphertext, secret_auth_tag, secret_wrap_iv, secret_wrap_tag, secret_wrapped_dek)
     VALUES ($1, $2, 'slack', 'Delivery target', $3, 1, 'delivery-key', '\\x00', '\\x01', '\\x02', '\\x03', '\\x04', '\\x05')`,
    [id, workspace, groups],
  );
  return id;
}

// A scheduled post with one target on a channel and a failed operation on it; `author` decides who the bell tells.
async function plantFailure(client: Client, author: "user" | "service"): Promise<string> {
  const channel = (
    await client.query(
      `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name,
         connection_state) VALUES ($1, 'fixture_oauth', 'profile', $2, 'Company page', 'connected') RETURNING id`,
      [ws, randomUUID()],
    )
  ).rows[0].id as string;
  const post = (
    await client.query(
      `INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, $2, $3, 'scheduled') RETURNING id`,
      [ws, author, people.editor],
    )
  ).rows[0].id as string;
  const version = (
    await client.query(
      `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
       VALUES ($1, $2, 1, 'scheduled', $3::jsonb, $4, $5) RETURNING id`,
      [
        ws,
        post,
        JSON.stringify({
          version: 1,
          draft: { variants: [{ text: "delivery" }] },
          resolved: { variants: [] },
          media: {},
        }),
        createHash("sha256").update(post).digest(),
        people.editor,
      ],
    )
  ).rows[0].id as string;
  await client.query("UPDATE app.posts SET current_version_id = $3 WHERE workspace_id = $1 AND id = $2", [
    ws,
    post,
    version,
  ]);
  const variant = (
    await client.query(
      `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, local_due, due_tz, due_at,
         frozen_version_id)
       VALUES ($1, $2, $3, 'scheduled', now() + interval '1 day', 'UTC', now() + interval '1 day', $4) RETURNING id`,
      [ws, post, channel, version],
    )
  ).rows[0].id as string;
  await client.query("BEGIN");
  await client.query("SET LOCAL session_replication_role = replica");
  const operation = (
    await client.query(
      `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
         fencing_token, last_actor, due_at, lateness_deadline, idempotency_marker, requested_by)
       VALUES ($1, $2, $3, 'fixture_oauth', 'publish.fixture_oauth', 'publish', 'failed', 'none', 1, 'S', now(),
         now() + interval '2 hours', $4, $5) RETURNING id`,
      [ws, variant, channel, randomUUID(), people.editor],
    )
  ).rows[0].id as string;
  await client.query("COMMIT");
  return operation;
}

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await admin(async (client) => {
    ws = await seedWorkspace(client);
    otherWs = await seedWorkspace(client);
    people.editor = await plantMember(client, "editor");
    people.admin = await plantMember(client, "admin");
    targets.failures = await plantTarget(client, ws, ["post_failed"]);
    targets.missed = await plantTarget(client, ws, ["post_missed"]);
    targets.access = await plantTarget(client, ws, ["channel_access"]);
    targets.foreign = await plantTarget(client, otherWs, ["post_failed", "channel_access"]);
  });
}, 60_000);
afterAll(() => db.drop());

const plant = (type: string, payload: object) =>
  admin(
    async (client) =>
      (
        await client.query(
          "INSERT INTO app.outbox (id, created_at, xid, workspace_id, type, payload) VALUES ($1, now(), '1'::xid8, $2, $3, $4) RETURNING id",
          [randomUUID(), ws, type, JSON.stringify(payload)],
        )
      ).rows[0].id as string,
  );
const tick = () =>
  createOutboxRelay({
    pool: db.pool("worker"),
    handlers: notificationHandlers({ pool: db.pool("worker") }),
    logger,
    batch: 50,
  }).tick();
const deliveries = async (outbox: string) =>
  (
    await rows(
      "SELECT target_id, state FROM app.notification_deliveries WHERE source_outbox_id = $1 ORDER BY target_id",
      [outbox],
    )
  ).map((row) => row.target_id as string);
const bellRows = async (outbox: string) =>
  Number(
    (await rows("SELECT count(*) AS n FROM app.notifications WHERE source_outbox_id = $1", [outbox]))[0]?.n,
  );

describe("one delivery for each event and target", () => {
  it("an outbox row the relay ran again after it lost it leaves one delivery for the target that receives its group", async () => {
    const operation = await admin((client) => plantFailure(client, "user"));
    const outbox = await plant("operation.failed", { operation_id: operation });
    await tick();
    expect(await deliveries(outbox)).toEqual([targets.failures]);
    await admin((client) =>
      client.query("UPDATE app.outbox SET dispatched_at = NULL, claimed_until = NULL WHERE id = $1", [
        outbox,
      ]),
    );
    await tick();
    expect(await deliveries(outbox)).toEqual([targets.failures]);
    expect(await bellRows(outbox)).toBe(1);
  });

  it("a scan notice that runs again leaves one delivery, keyed by its kind, subject and level", async () => {
    const subject = randomUUID();
    const notice = () =>
      withSystem(db.pool("worker"), "ledger", (tx) =>
        tx.query("SELECT app.notice_create($1, $2, 'token_expiry', $3, 'g1:7d', '{}'::jsonb)", [
          ws,
          people.admin,
          subject,
        ]),
      );
    await notice();
    await notice();
    const found = await rows(
      "SELECT target_id FROM app.notification_deliveries WHERE kind = 'token_expiry' AND subject_id = $1 AND source_outbox_id IS NULL",
      [subject],
    );
    expect(found.map((row) => row.target_id)).toEqual([targets.access]);
  });

  it("an event that tells no member still reaches the target, once", async () => {
    const operation = await admin((client) => plantFailure(client, "service"));
    const outbox = await plant("operation.failed", { operation_id: operation });
    await tick();
    await admin((client) =>
      client.query("UPDATE app.outbox SET dispatched_at = NULL, claimed_until = NULL WHERE id = $1", [
        outbox,
      ]),
    );
    await tick();
    expect(await bellRows(outbox)).toBe(0);
    expect(await deliveries(outbox)).toEqual([targets.failures]);
  });
});

describe("the member's preferences, obeyed by the fan-out", () => {
  const preference = (group: string, channel: string, enabled: boolean) =>
    admin((client) =>
      client.query(
        `INSERT INTO app.notification_preferences (workspace_id, member_id, event_type, channel, enabled)
         VALUES ($1, (SELECT m.id FROM app.workspace_members m WHERE m.workspace_id = $1 AND m.user_id = $2), $3, $4, $5)`,
        [ws, people.editor, group, channel, enabled],
      ),
    );
  const mails = async () =>
    (
      await rows(
        `SELECT 1 FROM app.email_outbox e JOIN auth."user" u ON u.email = e.recipient
         WHERE u.id = $1 AND e.template = 'operation_failed'`,
        [people.editor],
      )
    ).length;

  it("a bell switched off keeps the row hidden, a mail switched off queues none, and the others still go", async () => {
    const before = await mails();
    const failure = () => admin((client) => plantFailure(client, "user"));
    const first = await plant("operation.failed", { operation_id: await failure() });
    await tick();
    expect(await mails()).toBe(before + 1);

    await preference("post_failed", "in_app", false);
    const hidden = await plant("operation.failed", { operation_id: await failure() });
    await tick();
    const kept = await rows("SELECT in_app FROM app.notifications WHERE source_outbox_id = $1", [hidden]);
    expect(kept).toEqual([{ in_app: false }]);
    expect(await mails()).toBe(before + 2);

    await preference("post_failed", "email", false);
    const silent = await plant("operation.failed", { operation_id: await failure() });
    await tick();
    expect(await mails()).toBe(before + 2);
    expect(await bellRows(silent)).toBe(1);
    expect(await bellRows(first)).toBe(1);
  });
});
