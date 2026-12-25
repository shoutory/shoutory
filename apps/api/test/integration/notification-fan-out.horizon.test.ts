import { createHash, randomUUID } from "node:crypto";
import { cloneTemplate, readTestEnv, type TestDatabase, withAdminClient } from "@shoutory/db/testing";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { notificationHandlers, SILENT_TYPES } from "../../src/jobs/notifications.js";
import { createOutboxRelay, type OutboxHandlers } from "../../src/jobs/outbox-relay.js";
import { createLogger } from "../../src/logging/logger.js";
import { seedWorkspace } from "../support/ledger-seed.js";

// The relay turns an outbox row of a request-side event into the notifications of the people it is for, once, and ends
// every type that notifies nobody as dispatched. The rows are planted below the visibility horizon, as the relay test does.
const env = readTestEnv();
let db: TestDatabase;
const lines: string[] = [];
const logger = createLogger({ secrets: [], stream: { write: (line) => void lines.push(line) } });
const admin = <T>(run: Parameters<typeof withAdminClient<T>>[2]) => withAdminClient(env, db.name, run);
type Client = Parameters<Parameters<typeof admin>[0]>[0];
const rows = (sql: string, params: unknown[] = []) =>
  admin(async (client) => (await client.query(sql, params)).rows);
const CANARY = "post-text-canary-1";

const people = { owner: "", admin: "", editor: "", approver: "" };
type Person = keyof typeof people;
let ws = "";
const world = { post: "", variant: "", operation: "", open: "", closed: "", second: "" };

async function member(client: Client, name: Person, role: string) {
  const id = randomUUID();
  people[name] = id;
  await client.query('INSERT INTO auth."user" (id, name, email, email_verified) VALUES ($1, $2, $3, true)', [
    id,
    `fan-out-${name}`,
    `${id}@example.test`,
  ]);
  await client.query(
    `INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
     VALUES ($1, $2, (SELECT r.id FROM app.roles r WHERE r.workspace_id IS NULL AND r.key = $3))`,
    [ws, id, role],
  );
}

// A scheduled post of the editor, its one target on a channel, and the version the target is frozen to.
async function plantPost(client: Client) {
  const channel = (
    await client.query(
      `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name,
         connection_state) VALUES ($1, 'fixture_oauth', 'profile', $2, 'Company page', 'connected') RETURNING id`,
      [ws, randomUUID()],
    )
  ).rows[0].id as string;
  const post = (
    await client.query(
      `INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, 'user', $2, 'scheduled')
       RETURNING id`,
      [ws, people.editor],
    )
  ).rows[0].id as string;
  const snapshot = {
    version: 1,
    draft: { variants: [{ text: CANARY }] },
    resolved: { variants: [] },
    media: {},
  };
  const version = (
    await client.query(
      `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
       VALUES ($1, $2, 1, 'scheduled', $3::jsonb, $4, $5) RETURNING id`,
      [ws, post, JSON.stringify(snapshot), createHash("sha256").update(post).digest(), people.editor],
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
  return { channel, post, version, variant };
}

async function plantFailedOperation(client: Client, planted: { channel: string; variant: string }) {
  await client.query("BEGIN");
  await client.query("SET LOCAL session_replication_role = replica");
  const operation = (
    await client.query(
      `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
         fencing_token, last_actor, due_at, lateness_deadline, idempotency_marker, requested_by)
       VALUES ($1, $2, $3, 'fixture_oauth', 'publish.fixture_oauth', 'publish', 'failed', 'none', 1, 'S', now(),
         now() + interval '2 hours', $4, $5) RETURNING id`,
      [ws, planted.variant, planted.channel, randomUUID(), people.editor],
    )
  ).rows[0].id as string;
  await client.query("COMMIT");
  return operation;
}

// One policy, and three requests of the post: open at a step whose candidates are the approver and the admin, closed,
// and one that waits for changes (only one request of a post is open at a time).
async function plantRequests(client: Client, planted: { post: string; version: string }) {
  const policy = (
    await client.query(
      "INSERT INTO app.approval_policies (workspace_id, deletes_need_approval) VALUES ($1, true) RETURNING id",
      [ws],
    )
  ).rows[0].id as string;
  const plan = [
    { step_no: 1, kind: "members", min_approvals: 1, approvers: [people.approver, people.admin] },
  ];
  const request = async (state: string) =>
    (
      await client.query(
        `INSERT INTO app.approval_requests (workspace_id, post_id, version_id, kind, policy_id, policy_version, step_plan,
           state, cycle, variant_fingerprints, requested_by)
         VALUES ($1, $2, $3, 'publish', $4, 1, $5::jsonb, $6, 0, '{}'::jsonb, $7) RETURNING id`,
        [ws, planted.post, planted.version, policy, JSON.stringify(plan), state, people.editor],
      )
    ).rows[0].id as string;
  return {
    open: await request("open"),
    closed: await request("approved"),
    second: await request("changes_requested"),
  };
}

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await admin(async (client) => {
    ws = await seedWorkspace(client);
    people.owner = (
      await client.query("SELECT user_id FROM app.workspace_members WHERE workspace_id = $1", [ws])
    ).rows[0].user_id;
    for (const [name, role] of [
      ["admin", "admin"],
      ["editor", "editor"],
      ["approver", "approver"],
    ] as const)
      await member(client, name, role);
    const planted = await plantPost(client);
    const operation = await plantFailedOperation(client, planted);
    Object.assign(world, { post: planted.post, variant: planted.variant, operation });
    Object.assign(world, await plantRequests(client, planted));
  });
});
afterAll(() => db.drop());

const plant = (type: string, payload: object, workspace: string | null = ws) =>
  admin(
    async (client) =>
      (
        await client.query(
          "INSERT INTO app.outbox (id, created_at, xid, workspace_id, type, payload) VALUES ($1, now(), '1'::xid8, $2, $3, $4) RETURNING id",
          [randomUUID(), workspace, type, JSON.stringify(payload)],
        )
      ).rows[0].id as string,
  );
const relay = (handlers: OutboxHandlers = notificationHandlers({ pool: db.pool("worker") })) =>
  createOutboxRelay({ pool: db.pool("worker"), handlers, logger, batch: 50 });
const run = async (...planted: Promise<string>[]) => {
  const ids = await Promise.all(planted);
  await relay().tick();
  return ids;
};
const given = async (outbox: string) =>
  (
    await rows(
      "SELECT kind, level, subject_id, user_id FROM app.notifications WHERE source_outbox_id = $1 ORDER BY user_id",
      [outbox],
    )
  ).map((row) => ({
    kind: row.kind as string,
    level: row.level as string,
    subject: row.subject_id as string,
    user: row.user_id as string,
  }));
const ended = async (outbox: string) =>
  (
    await rows(
      "SELECT dispatched_at IS NOT NULL AS dispatched, dead_at IS NOT NULL AS dead FROM app.outbox WHERE id = $1",
      [outbox],
    )
  )[0] as { dispatched: boolean; dead: boolean };
const sortedUsers = (...who: Person[]) => who.map((name) => people[name]).sort();

const onRequest =
  (extra: object = {}) =>
  () => ({ request_id: world.open, post_id: world.post, ...extra });
const onVariant =
  (extra: object = {}) =>
  () => ({ variant_id: world.variant, ...extra });
const onOperation = () => ({ operation_id: world.operation });
const decided = (decision: string, outcome: string) => onRequest({ decision, step_no: 1, outcome });
const UNDERSTOOD = {
  editor: ["editor"],
  deciders: ["approver", "admin"],
  owners: ["owner", "admin"],
  ownersAndAuthor: ["owner", "admin", "editor"],
} as const;

// The outbox type, the kind and level it gives, the payload, what the item is about, and who is told.
const EVENTS: [string, string, string, () => object, "open" | "post" | "operation", readonly Person[]][] = [
  [
    "approval.requested",
    "approval_requested",
    "requested",
    onRequest({ kind: "publish" }),
    "open",
    UNDERSTOOD.deciders,
  ],
  [
    "approval.decided",
    "approval_progress",
    "recorded",
    decided("approve", "recorded"),
    "open",
    UNDERSTOOD.deciders,
  ],
  [
    "approval.decided",
    "approval_approved",
    "approved",
    decided("approve", "approved"),
    "open",
    UNDERSTOOD.editor,
  ],
  [
    "approval.decided",
    "approval_rejected",
    "rejected",
    decided("reject", "rejected"),
    "open",
    UNDERSTOOD.editor,
  ],
  [
    "approval.decided",
    "approval_changes_requested",
    "changes",
    decided("request_changes", "changes_requested"),
    "open",
    UNDERSTOOD.editor,
  ],
  ["approval.undone", "approval_undone", "undone", onRequest({ step_no: 1 }), "open", UNDERSTOOD.editor],
  ["approval.admission_blocked", "approval_blocked", "blocked", onVariant(), "post", UNDERSTOOD.editor],
  [
    "approval.grant_revoked",
    "approval_grant_revoked",
    "version_changed",
    onVariant({ reason: "version_changed" }),
    "post",
    UNDERSTOOD.editor,
  ],
  [
    "approval.invalidated",
    "approval_invalidated",
    "policy_changed",
    onRequest({ reason: "policy_changed" }),
    "open",
    UNDERSTOOD.editor,
  ],
  [
    "approval.manifest_changed",
    "approval_manifest_changed",
    "manifest_changed",
    onRequest(),
    "open",
    UNDERSTOOD.editor,
  ],
  [
    "approval.withdrawn",
    "approval_withdrawn",
    "withdrawn",
    onRequest({ reason: "policy_changed" }),
    "open",
    UNDERSTOOD.editor,
  ],
  [
    "approval.no_eligible_approver",
    "approval_no_approver",
    "none",
    onRequest(),
    "open",
    UNDERSTOOD.ownersAndAuthor,
  ],
  ["operation.failed", "operation_failed", "failed", onOperation, "operation", UNDERSTOOD.editor],
  [
    "operation.late_evidence",
    "operation_late_evidence",
    "late_evidence",
    onOperation,
    "operation",
    UNDERSTOOD.editor,
  ],
  ["operation.missed", "operation_missed", "missed", onOperation, "operation", UNDERSTOOD.editor],
];

describe("each outbox type of a request-side event gives its notification to its people", () => {
  it.each(EVENTS)("%s gives %s", async (type, kind, level, payload, about, who) => {
    const [outbox] = await run(plant(type, payload()));
    expect(await given(outbox as string)).toEqual(
      sortedUsers(...who).map((user) => ({ kind, level, subject: world[about], user })),
    );
    expect(await ended(outbox as string)).toEqual({ dispatched: true, dead: false });
  });
});

describe("a post an agent wrote that nobody can approve", () => {
  it("tells the person behind the agent beside the admins", async () => {
    const authored = (kind: string, author: string, origin: string | null) =>
      admin(async (client) => {
        await client.query("BEGIN");
        await client.query("SET LOCAL session_replication_role = replica");
        await client.query(
          "UPDATE app.posts SET author_kind = $2, author_id = $3, origin_principal = $4 WHERE id = $1",
          [world.post, kind, author, origin],
        );
        await client.query("COMMIT");
      });
    await authored("service", randomUUID(), people.approver);
    const [outbox] = await run(plant("approval.no_eligible_approver", onRequest()()));
    expect((await given(outbox as string)).map((row) => row.user)).toEqual(
      sortedUsers("owner", "admin", "approver"),
    );
    await authored("user", people.editor, null);
  });
});

const invalidated = (request: string) => ({
  request_id: request,
  post_id: world.post,
  reason: "policy_changed",
});

describe("the notice of late proof that stopped a replacement", () => {
  it("carries that fact to the item and to the mail", async () => {
    const [outbox] = await run(
      plant("operation.late_evidence", { operation_id: world.operation, replacement_stopped: true }),
    );
    const item = await rows("SELECT vars FROM app.notifications WHERE source_outbox_id = $1", [outbox]);
    expect(item[0]?.vars).toMatchObject({ replacement_stopped: true });
    const mail = await rows(
      "SELECT vars FROM app.email_outbox WHERE template = 'operation_late_evidence' ORDER BY id DESC LIMIT 1",
    );
    expect(mail[0]?.vars).toMatchObject({ replacement_stopped: true });
  });
});

describe("a suspended person is told nothing", () => {
  it("writes no item and no mail for a suspended author", async () => {
    const suspend = (at: Date | null) =>
      rows('UPDATE auth."user" SET suspended_at = $2 WHERE id = $1', [people.editor, at]);
    await suspend(new Date("2026-11-20T10:00:00Z"));
    try {
      const mails = () => rows("SELECT count(*)::int AS n FROM app.email_outbox");
      const before = await mails();
      const [outbox] = await run(plant("approval.decided", decided("reject", "rejected")()));
      expect([await given(outbox as string), await mails()]).toEqual([[], before]);
    } finally {
      await suspend(null);
    }
  });
});

describe("repeated events and events with nothing to say", () => {
  it("a second request on one post and two decisions on one request each give their own item", async () => {
    const [first, second] = await run(
      plant("approval.invalidated", invalidated(world.open)),
      plant("approval.invalidated", invalidated(world.second)),
    );
    expect((await given(first as string)).map((one) => one.subject)).toEqual([world.open]);
    expect((await given(second as string)).map((one) => one.subject)).toEqual([world.second]);
    const recorded = decided("approve", "recorded")();
    const [a, b] = await run(plant("approval.decided", recorded), plant("approval.decided", recorded));
    expect([(await given(a as string)).length, (await given(b as string)).length]).toEqual([2, 2]);
  });

  it("a request that has closed when the fan-out runs writes nothing, and its row is dispatched", async () => {
    const [outbox] = await run(
      plant("approval.requested", { request_id: world.closed, post_id: world.post, kind: "publish" }),
    );
    expect(await given(outbox as string)).toEqual([]);
    expect(await ended(outbox as string)).toEqual({ dispatched: true, dead: false });
  });
});

describe("events that give nobody a notification", () => {
  it("a request whose current step is not in its plan writes nothing, and its row is dispatched", async () => {
    const plan = (steps: object[]) =>
      admin((client) =>
        client.query("UPDATE app.approval_requests SET step_plan = $2::jsonb WHERE id = $1", [
          world.open,
          JSON.stringify(steps),
        ]),
      );
    const kept = (await rows("SELECT step_plan FROM app.approval_requests WHERE id = $1", [world.open]))[0]
      ?.step_plan as object[];
    await plan([{ step_no: 2, kind: "members", min_approvals: 1, approvers: [people.approver] }]);
    try {
      const [outbox] = await run(plant("approval.requested", onRequest({ kind: "publish" })()));
      expect(await given(outbox as string)).toEqual([]);
      expect(await ended(outbox as string)).toEqual({ dispatched: true, dead: false });
    } finally {
      await plan(kept);
    }
  });

  it.each(SILENT_TYPES)("%s notifies nobody and ends dispatched, never dead", async (type) => {
    const [outbox] = await run(plant(type, onOperation()));
    expect(await given(outbox as string)).toEqual([]);
    expect(await ended(outbox as string)).toEqual({ dispatched: true, dead: false });
  });

  it("a fan-out row that cannot be handled ends dead at its cap, writes nothing and leaves the other rows alone", async () => {
    const broken = await plant("approval.requested", { request_id: world.open }, null);
    const fine = await plant("operation.failed", onOperation());
    for (let claims = 0; claims < 6; claims++) {
      await relay().tick();
      await admin((client) =>
        client.query("UPDATE app.outbox SET claimed_until = now() - interval '1 second' WHERE id = $1", [
          broken,
        ]),
      );
    }
    expect(await given(broken)).toEqual([]);
    expect(await ended(broken)).toMatchObject({ dead: true });
    expect((await given(fine)).length).toBe(1);
    expect(lines.join("\n")).not.toContain(world.open);
  });
});

describe("a notification of the fan-out holds ids and codes", () => {
  it("never the text of the post, and only the keys the panel knows", async () => {
    const outboxes = await run(
      plant("operation.failed", onOperation()),
      plant("approval.requested", onRequest()()),
    );
    const found = await rows("SELECT vars FROM app.notifications WHERE source_outbox_id = ANY ($1)", [
      outboxes,
    ]);
    expect(found.length).toBeGreaterThan(0);
    expect(JSON.stringify(found)).not.toContain(CANARY);
    const keys = new Set(found.flatMap((row) => Object.keys(row.vars as object)));
    const known = ["post_id", "variant_id", "request_id", "name", "reason"];
    expect([...keys].every((key) => known.includes(key))).toBe(true);
  });
});
