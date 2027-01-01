import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import { plantAgent } from "../support/agent-seed.js";
import { approvalDb, LEDGER } from "../support/approval-db.js";
import {
  freshWorkspace,
  markNeedsApproval,
  plantOperation,
  plantPolicy,
  plantPost,
  plantRequest,
  seat,
} from "../support/approval-seed.js";
import { asUser, U } from "../support/members-seed.js";
import { plantContact } from "../support/portal-seed.js";

// The floor of the notification centre: a notification comes from an outbox row once, reaches only people who may have
// it, and is read only by its own reader through the read-state definers. Every row that expects nothing written also
// holds a positive control, so a missing definer cannot pass it.
const t = approvalDb();

const fanOut = (type: string, outbox: string, workspace: string, payload: object, ctx: TenantCtx = LEDGER) =>
  t.exec(
    ctx,
    "SELECT app.notification_fan_out($1, $2, $3, $4::jsonb) AS written",
    [type, outbox, workspace, JSON.stringify(payload)],
    "worker",
  );

async function failedOperation(ws: string, author: string = U.editor, kind: "user" | "service" = "user") {
  return t.admin(async (client) => {
    const planted = await plantPost(client, ws, { author, state: "scheduled" });
    if (kind === "service") {
      await client.query("UPDATE app.posts SET author_kind = 'service' WHERE workspace_id = $1 AND id = $2", [
        ws,
        planted.post,
      ]);
    }
    const [variant, channel] = [planted.variants[0] as string, planted.channels[0] as string];
    const operation = await plantOperation(client, ws, { variant, channel, state: "failed" });
    return { post: planted.post, operation };
  });
}
const failed = (operation: string) => ({ operation_id: operation, from: "processing", to: "failed" });
const forSource = (outbox: string) =>
  t.rows("SELECT user_id FROM app.notifications WHERE source_outbox_id = $1 ORDER BY user_id", [outbox]);
const forSubject = (subject: string) =>
  t.rows("SELECT user_id FROM app.notifications WHERE subject_id = $1 ORDER BY user_id", [subject]);
const sorted = (users: string[]) => [...users].sort();
const twoFresh = async () => {
  const [first, second] = await t.admin(async (client) => [
    await freshWorkspace(client),
    await freshWorkspace(client),
  ]);
  return [first as string, second as string] as const;
};

async function requested(ws: string, approvers: string[]) {
  return t.admin(async (client) => {
    const { policy, plan } = await plantPolicy(client, ws, {
      steps: [{ step_no: 1, kind: "members", min_approvals: 1, approvers }],
    });
    const planted = await plantPost(client, ws, { author: U.editor });
    const request = await plantRequest(client, ws, { planted, policy, plan, requestedBy: U.editor });
    return { request, post: planted.post };
  });
}
const requestedEvent = (made: { request: string; post: string }) => ({
  request_id: made.request,
  post_id: made.post,
  kind: "publish",
});

describe("replaying an outbox row creates no second notification for a user", () => {
  it.each([
    [
      "operation.failed",
      async (ws: string) => {
        const made = await failedOperation(ws);
        return { payload: failed(made.operation), subject: made.operation, users: [U.editor] };
      },
    ],
    [
      "approval.requested",
      async (ws: string) => {
        const made = await requested(ws, [U.approver, U.admin]);
        return { payload: requestedEvent(made), subject: made.request, users: [U.approver, U.admin] };
      },
    ],
  ])("%s: the second delivery of one row writes nothing, another row writes again", async (type, plant) => {
    const ws = await t.admin((client) => freshWorkspace(client));
    const { payload, subject, users } = await plant(ws);
    const outbox = randomUUID();
    const first = await fanOut(type, outbox, ws, payload);
    expect([first.error, first.rows[0]?.written]).toEqual([undefined, users.length]);
    const replay = await fanOut(type, outbox, ws, payload);
    expect([replay.error, replay.rows[0]?.written]).toEqual([undefined, 0]);
    expect((await forSource(outbox)).map((row) => row.user_id)).toEqual(sorted(users));
    const mails = await t.rows(
      "SELECT recipient, count(*)::int AS n FROM app.email_outbox WHERE workspace_id = $1 GROUP BY recipient",
      [ws],
    );
    expect(mails).toHaveLength(users.length);
    expect(mails.every((row) => row.n === 1)).toBe(true);
    const again = await fanOut(type, randomUUID(), ws, payload);
    expect([again.error, again.rows[0]?.written]).toEqual([undefined, users.length]);
    expect(await forSubject(subject)).toHaveLength(users.length * 2);
  });
});

// Makes a planted post one that an agent of `person` wrote, and answers the agent.
async function givenToAnAgent(ws: string, post: string, person: string): Promise<string> {
  return t.admin(async (client) => {
    const { key } = await plantAgent(client, { ws, createdBy: person });
    await client.query(
      "UPDATE app.posts SET author_kind = 'service', author_id = $2, origin_principal = $2 WHERE id = $1",
      [post, key],
    );
    return key;
  });
}

describe("what happens to an agent's post is told to the person behind the agent", () => {
  it.each([
    [
      "operation.failed",
      async (ws: string) => {
        const made = await failedOperation(ws);
        await givenToAnAgent(ws, made.post, U.editor);
        return failed(made.operation);
      },
    ],
    [
      "approval.decided",
      async (ws: string) => {
        const made = await requested(ws, [U.approver]);
        const agent = await givenToAnAgent(ws, made.post, U.editor);
        await t.rows("UPDATE app.approval_requests SET requested_by = $2 WHERE id = $1", [
          made.request,
          agent,
        ]);
        return { ...requestedEvent(made), outcome: "approved" };
      },
    ],
  ])("%s", async (type, plant) => {
    const ws = await t.admin((client) => freshWorkspace(client));
    const payload = await plant(ws);
    const outbox = randomUUID();
    expect((await fanOut(type, outbox, ws, payload)).error).toBeUndefined();
    expect((await forSource(outbox)).map((row) => row.user_id)).toEqual([U.editor]);
  });
});

describe("a missed post of someone who left is told to the admins", () => {
  // The author is no member of the workspace any more, so no one else would hear of it.
  it.each([
    "operation.missed",
    "operation.failed",
    "operation.late_evidence",
    "post.edit_failed",
    "post.delete_failed",
  ])("%s", async (type) => {
    const ws = await t.admin((client) => freshWorkspace(client));
    const made = await failedOperation(ws, U.outsider);
    const outbox = randomUUID();
    const answer = await fanOut(type, outbox, ws, failed(made.operation));
    expect(answer.error).toBeUndefined();
    expect((await forSource(outbox)).map((row) => row.user_id)).toEqual(sorted([U.owner, U.admin]));
  });
});

describe("a failed send of a part that another send published", () => {
  it("tells nobody, while the same failure without that send does", async () => {
    const ws = await t.admin((client) => freshWorkspace(client));
    const [alone, beside] = [await failedOperation(ws), await failedOperation(ws)];
    await t.admin(async (client) => {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(
        `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, part_index, state,
           effect, last_actor, due_at, lateness_deadline, idempotency_marker, requested_by)
         SELECT workspace_id, variant_id, channel_id, provider_id, queue, kind, part_index, 'published', 'confirmed',
           last_actor, due_at, lateness_deadline, $2, requested_by FROM app.operations WHERE id = $1`,
        [beside.operation, randomUUID()],
      );
      await client.query("COMMIT");
    });

    const control = await fanOut("operation.failed", randomUUID(), ws, failed(alone.operation));
    const answer = await fanOut("operation.failed", randomUUID(), ws, failed(beside.operation));

    expect([control.rows[0]?.written, answer.rows[0]?.written]).toEqual([1, 0]);
    expect(await forSubject(beside.operation)).toEqual([]);
  });
});

describe("a failure says what failed", () => {
  it.each([
    { kind: "publish", told: undefined },
    { kind: "edit", told: "edit" },
    { kind: "delete", told: "delete" },
  ])("of a $kind", async ({ kind, told }) => {
    const ws = await t.admin((client) => freshWorkspace(client));
    const { operation } = await failedOperation(ws);
    await t.admin(async (client) => {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query("UPDATE app.operations SET kind = $2 WHERE id = $1", [operation, kind]);
      await client.query("COMMIT");
    });
    await fanOut("operation.failed", randomUUID(), ws, failed(operation));
    const [notice] = await t.rows("SELECT vars FROM app.notifications WHERE subject_id = $1", [operation]);
    const [mail] = await t.rows("SELECT vars FROM app.email_outbox WHERE workspace_id = $1", [ws]);
    expect([notice?.vars.operation_kind, mail?.vars.operation_kind]).toEqual([told, told]);
  });
});

const removeMember = (ws: string, user: string) =>
  t.admin((client) =>
    client.query("DELETE FROM app.workspace_members WHERE workspace_id = $1 AND user_id = $2", [ws, user]),
  );
const suspendMember = (ws: string, user: string) =>
  t.admin((client) =>
    client.query(
      "UPDATE app.workspace_members SET status = 'suspended' WHERE workspace_id = $1 AND user_id = $2",
      [ws, user],
    ),
  );
type Who = { who: string; kind: "user" | "service" };
const userAuthor = (who: string): Who => ({ who, kind: "user" });
const afterwards = (change: (ws: string) => Promise<unknown>, who: string) => async (ws: string) => {
  await change(ws);
  return userAuthor(who);
};
const REFUSED: [string, (ws: string) => Promise<Who>][] = [
  ["a member removed after the event", afterwards((ws) => removeMember(ws, U.viewer), U.viewer)],
  ["a suspended member", afterwards((ws) => suspendMember(ws, U.viewer), U.viewer)],
  ["a user who was never a member", async () => userAuthor(U.outsider)],
  ["a service author", async () => ({ who: U.editor, kind: "service" })],
  ["a portal contact", async (ws) => userAuthor(await t.admin((client) => plantContact(client, ws)))],
];

describe("the fan-out tells the admins in place of a person who may not have the notification", () => {
  it.each(REFUSED)("%s", async (_name, plant) => {
    const ws = await t.admin((client) => freshWorkspace(client));
    const control = await failedOperation(ws);
    const kept = await fanOut("operation.failed", randomUUID(), ws, failed(control.operation));
    expect([kept.error, kept.rows[0]?.written]).toEqual([undefined, 1]);
    const { who, kind } = await plant(ws);
    const made = await failedOperation(ws, who, kind);
    const answer = await fanOut("operation.failed", randomUUID(), ws, failed(made.operation));
    expect([answer.error, answer.rows[0]?.written]).toEqual([undefined, 2]);
    expect((await forSubject(made.operation)).map((row) => row.user_id).sort()).toEqual(
      sorted([U.owner, U.admin]),
    );
    expect((await forSubject(control.operation)).map((row) => row.user_id)).toEqual([U.editor]);
  });

  it("a candidate removed after the request is not told, and the other candidate is", async () => {
    const ws = await t.admin((client) => freshWorkspace(client));
    const made = await requested(ws, [U.approver, U.admin]);
    await removeMember(ws, U.admin);
    const answer = await fanOut("approval.requested", randomUUID(), ws, requestedEvent(made));
    expect([answer.error, answer.rows[0]?.written]).toEqual([undefined, 1]);
    expect((await forSubject(made.request)).map((row) => row.user_id)).toEqual([U.approver]);
  });
});

describe("an author named as approver is told of a request only when they may decide it", () => {
  it.each([
    { marked: false, told: [U.approver, U.editor] },
    { marked: true, told: [U.approver] },
  ])("marked is $marked", async ({ marked, told }) => {
    const ws = await t.admin((client) => freshWorkspace(client));
    const made = await requested(ws, [U.approver, U.editor]);
    if (marked) await t.admin((client) => markNeedsApproval(client, ws, U.editor));
    const answer = await fanOut("approval.requested", randomUUID(), ws, requestedEvent(made));
    expect(answer.error).toBeUndefined();
    expect((await forSubject(made.request)).map((row) => row.user_id)).toEqual(sorted(told));
  });
});

describe("a withdrawal names who made it, and the author is told only when someone else did", () => {
  it("the definer puts the caller in the payload of the outbox row", async () => {
    const ws = await t.admin((client) => freshWorkspace(client));
    const made = await requested(ws, [U.approver]);
    const answer = await t.exec(seat(U.editor, ws), "SELECT app.withdraw_approval_request($1, $2, $3, $4)", [
      ws,
      made.request,
      `req-${randomUUID()}`,
      Buffer.alloc(32, 1),
    ]);
    expect(answer.error).toBeUndefined();
    const [row] = await t.rows(
      "SELECT payload ->> 'actor_id' AS actor FROM app.outbox WHERE type = 'approval.withdrawn' AND payload ->> 'request_id' = $1",
      [made.request],
    );
    expect(row?.actor).toBe(U.editor);
  });

  it.each([
    ["the author withdrew it", { actor_id: U.editor }, 0],
    ["another member withdrew it", { actor_id: U.admin }, 1],
    ["no one did: the system closed it", {}, 1],
  ])("%s", async (_name, actor, told) => {
    const ws = await t.admin((client) => freshWorkspace(client));
    const made = await requested(ws, [U.approver]);
    const payload = { request_id: made.request, post_id: made.post, reason: "withdrawn", ...actor };
    const answer = await fanOut("approval.withdrawn", randomUUID(), ws, payload);
    expect([answer.error, answer.rows[0]?.written]).toEqual([undefined, told]);
  });

  it.each([
    { asked: "editor", by: "owner", kind: "edit", told: [U.admin, U.editor] },
    { asked: "editor", by: "editor", kind: "edit", told: [U.admin] },
    { asked: "editor", by: "agent", kind: "edit", told: [U.admin] },
    { asked: "agent", by: "owner", kind: "edit", told: [U.admin, U.editor] },
    { asked: "agent", by: "editor", kind: "edit", told: [U.admin] },
    { asked: "editor", by: "owner", kind: "publish", told: [U.admin] },
    { asked: "editor", by: "agent", kind: "edit", author: "editor", told: [] },
    { asked: "editor", by: "editor", kind: "edit", author: "editor", told: [] },
  ] as const)("the $kind request of $asked, withdrawn by $by", async (row) => {
    const ws = await t.admin((client) => freshWorkspace(client));
    const { payload, request } = await t.admin(async (client) => {
      const agent = (await plantAgent(client, { ws, createdBy: U.editor, scopes: ["posts:create"] })).key;
      const person = { editor: U.editor, owner: U.owner, agent };
      const { policy, plan } = await plantPolicy(client, ws, {});
      const author = "author" in row ? person[row.author] : U.admin;
      const planted = await plantPost(client, ws, { author });
      const made = await plantRequest(client, ws, {
        planted,
        policy,
        plan,
        kind: row.kind,
        requestedBy: person[row.asked],
      });
      const facts = { request_id: made, post_id: planted.post, reason: "superseded_by_new_version" };
      return { request: made, payload: { ...facts, actor_id: person[row.by] } };
    });
    const answer = await fanOut("approval.withdrawn", randomUUID(), ws, payload);
    expect(answer.error).toBeUndefined();
    expect((await forSubject(request)).map((told) => told.user_id)).toEqual(sorted([...row.told]));
  });
});

const countIn = (ws: string) =>
  t.rows("SELECT count(*)::int AS n FROM app.notifications WHERE workspace_id = $1", [ws]);

// Each id of the payload is looked up inside the workspace of the outbox row, so a row of one workspace that names an
// object of another finds nothing there. The same row in its own workspace is the control.
describe("an outbox row names only objects of its own workspace", () => {
  it.each([
    [
      "operation.failed",
      async (ws: string) => ({ payload: failed((await failedOperation(ws)).operation), users: 1 }),
    ],
    [
      "approval.requested",
      async (ws: string) => {
        const made = await requested(ws, [U.approver, U.admin]);
        return { payload: requestedEvent(made), users: 2 };
      },
    ],
    [
      "approval.withdrawn",
      async (ws: string) => {
        const made = await requested(ws, [U.approver]);
        return { payload: { request_id: made.request, post_id: made.post, reason: "superseded" }, users: 1 };
      },
    ],
  ])("%s of workspace A naming an object of workspace B writes nothing", async (type, plant) => {
    const [mine, theirs] = await twoFresh();
    const { payload, users } = await plant(theirs);
    const control = await fanOut(type, randomUUID(), theirs, payload);
    expect([control.error, control.rows[0]?.written]).toEqual([undefined, users]);
    const before = await countIn(mine);
    const answer = await fanOut(type, randomUUID(), mine, payload);
    expect([answer.error, answer.rows[0]?.written]).toEqual([undefined, 0]);
    expect(await countIn(mine)).toEqual(before);
  });
});

async function world() {
  const [ws, other] = await twoFresh();
  const subjects = { expiry: randomUUID(), review: randomUUID() };
  const planted: Record<string, string> = {};
  // Ten seconds apart and in the past, so a test can name a time between two of them.
  const rows: [string, string, string, string, string, string, number][] = [
    ["olderLevel", ws, U.admin, "token_expiry", subjects.expiry, "g1:14d", 50],
    ["newerLevel", ws, U.admin, "token_expiry", subjects.expiry, "g1:7d", 40],
    ["review", ws, U.admin, "needs_human", subjects.review, "escalation_0", 30],
    ["ownersExpiry", ws, U.owner, "token_expiry", subjects.expiry, "g1:7d", 20],
    ["inOtherWorkspace", other, U.admin, "token_expiry", subjects.expiry, "g1:7d", 10],
  ];
  for (const [key, ...values] of rows) {
    planted[key] = (
      await t.rows(
        `INSERT INTO app.notifications (workspace_id, user_id, kind, subject_id, level, created_at)
         VALUES ($1, $2, $3, $4, $5, now() - make_interval(secs => $6)) RETURNING id`,
        values,
      )
    )[0]?.id as string;
  }
  return { ws, other, planted };
}
type World = Awaited<ReturnType<typeof world>>;

async function unread(w: World): Promise<string[]> {
  const names = new Map(Object.entries(w.planted).map(([name, id]) => [id, name]));
  const found = await t.rows(
    "SELECT id FROM app.notifications WHERE workspace_id = ANY ($1) AND read_at IS NULL",
    [[w.ws, w.other]],
  );
  return found.map((row) => names.get(row.id) as string).sort();
}
const EVERYTHING = ["inOtherWorkspace", "newerLevel", "olderLevel", "ownersExpiry", "review"];
const without = (...gone: string[]) => EVERYTHING.filter((name) => !gone.includes(name));
const markRead = (who: string, ws: string, id: string) =>
  t.exec(seat(who, ws), "SELECT app.notification_mark_read($1, $2) AS changed", [ws, id]);
const FOREVER = "2100-01-01T00:00:00.000Z";
// A snapshot from which every transaction so far has ended: it sees every row, so the time decides for the rows
// planted without a transaction id.
const SEES_ALL = "3:2000000000:";
const markAll = (who: string, ws: string, upTo: string = FOREVER) =>
  t.exec(
    seat(who, ws),
    "SELECT app.notification_mark_all_read($1, $2::timestamptz, $3::pg_snapshot) AS changed",
    [ws, upTo, SEES_ALL],
  );
const shownAt = async (id: string) =>
  (
    await t.rows(
      "SELECT to_char(date_trunc('milliseconds', created_at), 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS at FROM app.notifications WHERE id = $1",
      [id],
    )
  )[0]?.at as string;

describe("mark read and mark all read touch only the caller's rows of this workspace", () => {
  it.each<[string, (w: World) => ReturnType<typeof markRead>, number, string[]]>([
    [
      "an item of one's own: every level of it is read, nothing else",
      (w) => markRead(U.admin, w.ws, w.planted.newerLevel as string),
      1,
      without("olderLevel", "newerLevel"),
    ],
    [
      "the id of the older level leaves a newer level, which came after it was shown, unread",
      (w) => markRead(U.admin, w.ws, w.planted.olderLevel as string),
      1,
      without("olderLevel"),
    ],
    [
      "another user's id changes nothing",
      (w) => markRead(U.admin, w.ws, w.planted.ownersExpiry as string),
      0,
      EVERYTHING,
    ],
    [
      "one's own id in another workspace changes nothing when called for this one",
      (w) => markRead(U.admin, w.ws, w.planted.inOtherWorkspace as string),
      0,
      EVERYTHING,
    ],
    [
      "an id that does not exist changes nothing",
      (w) => markRead(U.admin, w.ws, randomUUID()),
      0,
      EVERYTHING,
    ],
  ])("mark read: %s", async (_name, call, changed, left) => {
    const w = await world();
    const answer = await call(w);
    expect([answer.error, answer.rows[0]?.changed]).toEqual([undefined, changed]);
    expect(await unread(w)).toEqual(left);
  });
});

describe("mark all read touches only the caller's items at or before the time it was given", () => {
  it("marks the caller's items of this workspace, counts items, and a second call changes nothing", async () => {
    const w = await world();
    const first = await markAll(U.admin, w.ws);
    expect([first.error, first.rows[0]?.changed]).toEqual([undefined, 2]);
    expect(await unread(w)).toEqual(without("olderLevel", "newerLevel", "review"));
    const second = await markAll(U.admin, w.ws);
    expect([second.error, second.rows[0]?.changed]).toEqual([undefined, 0]);
    expect(await unread(w)).toEqual(without("olderLevel", "newerLevel", "review"));
  });

  it("mark all read marks only what was at or before the time the panel showed", async () => {
    const w = await world();
    const shown = await shownAt(w.planted.newerLevel as string);
    const first = await markAll(U.admin, w.ws, shown);
    expect([first.error, first.rows[0]?.changed]).toEqual([undefined, 1]);
    expect(await unread(w)).toEqual(without("olderLevel", "newerLevel"));
  });

  it.each([
    ["a missing time", "NULL::timestamptz, '3:2000000000:'::pg_snapshot"],
    ["a missing snapshot", "now(), NULL::pg_snapshot"],
  ])("mark all read refuses %s", async (_name, args) => {
    const w = await world();
    const answer = await t.exec(
      seat(U.admin, w.ws),
      `SELECT app.notification_mark_all_read($1, ${args}) AS changed`,
      [w.ws],
    );
    expect(answer.error?.code).toBe("42501");
    expect(await unread(w)).toEqual(EVERYTHING);
  });
});

describe("a member removed after receiving a notification", () => {
  it("changes nothing with mark read or mark all read, and a member who stayed still can", async () => {
    const w = await world();
    await removeMember(w.ws, U.admin);
    const answers = [
      await markRead(U.admin, w.ws, w.planted.newerLevel as string),
      await markAll(U.admin, w.ws),
    ];
    expect(answers.map((answer) => answer.error?.code)).toEqual(["42501", "42501"]);
    expect(await unread(w)).toEqual(EVERYTHING);
    const kept = await markRead(U.owner, w.ws, w.planted.ownersExpiry as string);
    expect([kept.error, kept.rows[0]?.changed]).toEqual([undefined, 1]);
    expect(await unread(w)).toEqual(without("ownersExpiry"));
  });
});

const MAX_UUID = "ffffffff-ffff-ffff-ffff-ffffffffffff";
const READER: TenantCtx = { principalKind: "job", jobPurpose: "calendar_events" };
const jobWith = (jobPurpose?: string): TenantCtx => ({
  principalKind: "job",
  principalId: randomUUID(),
  ...(jobPurpose === undefined ? {} : { jobPurpose }),
});
const outsideOf = (outside: string): TenantCtx => ({ ...asUser(U.admin), workspaceIds: [outside] });

interface Call {
  readonly sql: string;
  readonly params: unknown[];
  readonly legit: [TenantCtx, "app" | "worker"];
  readonly refused: [TenantCtx, "app" | "worker"][];
}
// The caller each definer serves, and the callers it must refuse: another principal, another purpose, no purpose, a
// workspace the user is not in.
const calls: [string, (ws: string, outside: string, operation: string) => Call][] = [
  [
    "the fan-out: only the worker's ledger job",
    (ws, _outside, operation) => ({
      sql: "SELECT app.notification_fan_out($1, $2, $3, $4::jsonb)",
      params: ["operation.failed", randomUUID(), ws, JSON.stringify(failed(operation))],
      legit: [LEDGER, "worker"],
      refused: [
        [seat(U.admin, ws), "app"],
        [jobWith("share_open"), "worker"],
        [jobWith(), "worker"],
      ],
    }),
  ],
  [
    "mark read: only a user of the workspace",
    (ws) => ({
      sql: "SELECT app.notification_mark_read($1, $2)",
      params: [ws, randomUUID()],
      legit: [asUser(U.admin), "app"],
      refused: [
        [asUser(U.outsider), "app"],
        [LEDGER, "worker"],
      ],
    }),
  ],
  [
    "mark all read: only a user of the workspace",
    (ws) => ({
      sql: "SELECT app.notification_mark_all_read($1, $2::timestamptz, $3::pg_snapshot)",
      params: [ws, "2100-01-01T00:00:00.000Z", SEES_ALL],
      legit: [asUser(U.admin), "app"],
      refused: [
        [asUser(U.outsider), "app"],
        [LEDGER, "worker"],
      ],
    }),
  ],
  [
    "the replay reader: only a user of the workspace",
    (ws, outside) => ({
      sql: "SELECT * FROM app.notification_events_after($1, pg_current_xact_id(), $2::uuid, 10)",
      params: [ws, MAX_UUID],
      legit: [seat(U.admin, ws), "app"],
      refused: [
        [outsideOf(outside), "app"],
        [LEDGER, "worker"],
      ],
    }),
  ],
  [
    "the live reader: only the stream reader's job",
    (ws) => ({
      sql: "SELECT * FROM app.notification_events_since(pg_current_xact_id(), $1::uuid, 10)",
      params: [MAX_UUID],
      legit: [READER, "app"],
      refused: [
        [seat(U.admin, ws), "app"],
        [LEDGER, "worker"],
      ],
    }),
  ],
];

describe("the notification definers refuse a caller that is not theirs", () => {
  it.each(calls)("%s", async (_name, build) => {
    const [ws, outside] = await twoFresh();
    const { operation } = await failedOperation(ws);
    const call = build(ws, outside, operation);
    const run = ([ctx, pool]: [TenantCtx, "app" | "worker"]) => t.exec(ctx, call.sql, call.params, pool);
    expect((await run(call.legit)).error).toBeUndefined();
    const refused = await Promise.all(call.refused.map(run));
    expect(refused.map((answer) => answer.error?.code)).toEqual(call.refused.map(() => "42501"));
  });
});
