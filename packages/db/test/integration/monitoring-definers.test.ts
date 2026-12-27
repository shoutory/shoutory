import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";
import { approvalDb } from "../support/approval-db.js";
import { freshWorkspace, markNeedsApproval, plantPolicy, plantPost } from "../support/approval-seed.js";
import { U } from "../support/members-seed.js";
import { planting, plantSpace, plantTarget, type Target } from "../support/outcome-seed.js";

const env = readTestEnv();
let db: TestDatabase;

// Everything a figure must never carry: ids, names and texts of one workspace's channel and post.
const secret: string[] = [];
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await withAdminClient(env, db.name, (admin) =>
    planting(admin, async () => {
      const space = await plantSpace(admin, "hidden", { connection: "needs_reconnect" });
      const { post, variant, operations } = await plantTarget(admin, space, {
        text: "hidden-text",
        operations: [{ more: { idempotency_marker: "hidden-marker" } }],
      });
      secret.push(space.org, space.workspace, space.channel, space.author, post, variant, ...operations);
      secret.push(
        ...["organization", "workspace", "account", "channel", "text", "marker"].map(
          (what) => `hidden-${what}`,
        ),
      );
    }),
  );
});
afterAll(() => db.drop());

const answer = async (call: string, params: unknown[]) =>
  JSON.stringify(
    (await db.pool("app").query(`SELECT to_jsonb(f) AS row FROM app.${call} AS f`, params)).rows,
  );

const NOW = new Date();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const ago = (milliseconds: number) => new Date(NOW.getTime() - milliseconds);
// A UUID version 7 made at a given time, as an approval grant's id is.
const madeAt = (at: Date) => {
  const time = at.getTime().toString(16).padStart(12, "0");
  return `${time.slice(0, 8)}-${time.slice(8)}-7000-8000-000000000000`;
};

/** One target on a network of its own, so that its row in the figures is its alone. */
async function onItsOwnNetwork(...targets: Target[]): Promise<string> {
  const network = `net-${randomUUID().slice(0, 8)}`;
  await withAdminClient(env, db.name, (admin) =>
    planting(admin, async () => {
      const space = await plantSpace(admin, network, { provider: network });
      for (const target of targets) await plantTarget(admin, space, target);
    }),
  );
  return network;
}

type Row = Record<string, unknown> & { provider_id: string };
type Published = Record<"day" | "week" | "reasons" | "paused", Row[]>;
const published = async (network: string) => {
  const [{ f }] = (await db.pool("app").query("SELECT app.publish_figures($1) AS f", [NOW])).rows as [
    { f: Published },
  ];
  const own = (rows: Row[]) => rows.filter((row) => row.provider_id === network);
  return { day: own(f.day), week: own(f.week), reasons: own(f.reasons), paused: own(f.paused) };
};

const tried = (at: Date, error?: string) => ({ at, effectAt: at, ...(error ? { error } : {}) });
const sentAt = (at: Date, settled = at) => ({ settled, attempts: [tried(at)] });
const due = ago(3 * HOUR);
const late = (minutes: number) => new Date(due.getTime() + minutes * MINUTE);

// The second part of a thread as a resume makes it: due at the moment the person asked, under a marker of its own.
const resumedPart = (asked: Date, sent: Date) => ({
  part: 1,
  due: asked,
  ...sentAt(sent),
  more: { idempotency_marker: `resume-${randomUUID()}` },
});

const LATE: ReadonlyArray<readonly [string, Target, number]> = [
  ["sent at its time", { due, operations: [sentAt(due)] }, 0],
  ["sent at its time and confirmed hours later", { due, operations: [sentAt(due, ago(MINUTE))] }, 0],
  ["sent five minutes after its time", { due, operations: [sentAt(late(5))] }, 0],
  ["sent a second past five minutes", { due, operations: [sentAt(late(5 + 1 / 60))] }, 1],
  [
    "sent after a rate limit",
    { due, operations: [{ settled: late(20), attempts: [tried(due, "rate_limited"), tried(late(20))] }] },
    1,
  ],
  [
    "sent just after an approval that came after its time",
    { due, operations: [{ ...sentAt(late(61)), approval: madeAt(late(60)) }] },
    0,
  ],
  [
    "sent just after a person said to publish it late",
    {
      due,
      operations: [
        { state: "missed", settled: late(120), resolutions: [{ kind: "publish_late", at: late(150) }] },
        sentAt(late(151)),
      ],
    },
    0,
  ],
  [
    "sent again just after a person said it had not been posted",
    {
      due,
      operations: [
        {
          state: "superseded_after_unknown_outcome",
          settled: late(90),
          resolutions: [{ kind: "attest_not_executed", at: late(90) }],
        },
        sentAt(late(92)),
      ],
    },
    0,
  ],
  [
    "sent again just after a person chose to send it again",
    {
      due,
      operations: [
        {
          state: "superseded_after_unknown_outcome",
          settled: late(90),
          resolutions: [{ kind: "supersede", at: late(90) }],
        },
        sentAt(late(92)),
      ],
    },
    0,
  ],
  [
    "sent late before a person replaced a send that had already gone out",
    {
      due,
      operations: [
        sentAt(late(20)),
        {
          state: "superseded_after_unknown_outcome",
          settled: late(90),
          resolutions: [{ kind: "supersede", at: late(90) }],
        },
      ],
    },
    1,
  ],
  [
    "whose thread a person resumed, the next part sent just after",
    { due, operations: [sentAt(due), resumedPart(late(120), late(121))] },
    0,
  ],
  [
    "whose thread a person resumed, the next part sent ten minutes after",
    { due, operations: [sentAt(due), resumedPart(late(120), late(130))] },
    1,
  ],
];

describe("the publishing figures", () => {
  it.each(LATE)("counts a post %s", async (_title, target, lateOnes) => {
    const network = await onItsOwnNetwork(target);
    expect((await published(network)).week).toEqual([
      expect.objectContaining({ published: 1, late: lateOnes, failed: 0, recorded: 0 }),
    ]);
  });

  it.each([
    ["a day ago", DAY, 0, 1],
    ["just under a day ago", DAY - 1, 1, 1],
    ["seven days ago", 7 * DAY, 0, 0],
    ["just under seven days ago", 7 * DAY - 1, 0, 1],
  ])("places a post sent %s in its spans", async (_title, age, day, week) => {
    const network = await onItsOwnNetwork({ due: ago(age), operations: [sentAt(ago(age))] });
    const figures = await published(network);
    expect([figures.day.length, figures.week.length]).toEqual([day, week]);
  });

  it("keeps a post a person recorded apart, with or without its attempts", async () => {
    const recorded = { resolutions: [{ kind: "attest_published", at: ago(HOUR) }] };
    const network = await onItsOwnNetwork(
      { operations: [{ ...recorded, attempts: [tried(ago(HOUR))] }] },
      { operations: [recorded] },
      // Published by the system, its attempts since removed by their retention.
      {},
    );
    expect((await published(network)).week).toEqual([
      expect.objectContaining({ published: 1, recorded: 2, late: 0 }),
    ]);
  });

  it("names why posts failed by the last attempt, and what is paused now", async () => {
    const network = await onItsOwnNetwork(
      {
        operations: [
          {
            state: "failed",
            attempts: [tried(ago(2 * HOUR), "transient"), tried(ago(HOUR), "content_rejected")],
          },
        ],
      },
      { schedule: "in_progress", operations: [{ state: "paused", more: { reason_code: "quota" } }] },
    );
    const figures = await published(network);
    expect(figures.week).toEqual([expect.objectContaining({ published: 0, failed: 1 })]);
    expect(figures.reasons).toEqual([{ provider_id: network, reason: "content_rejected", total: 1 }]);
    expect(figures.paused).toEqual([{ provider_id: network, reason: "quota", total: 1 }]);
  });

  it("never names our own stop as a network's reason", async () => {
    const network = await onItsOwnNetwork({
      operations: [
        {
          state: "failed",
          attempts: [tried(ago(2 * HOUR), "content_rejected"), tried(ago(HOUR), "stopped")],
        },
      ],
    });
    expect((await published(network)).reasons).toEqual([
      { provider_id: network, reason: "content_rejected", total: 1 },
    ]);
  });
});

describe("the figures of work that does not move", () => {
  const figures = async () => {
    const [row] = (await db.pool("worker").query("SELECT * FROM app.stuck_figures($1)", [NOW])).rows;
    return [Number(row.stuck), Number(row.reconcile_backlog), Number(row.reconcile_overdue)];
  };
  const held = (state: string, more: Record<string, unknown>): Target => ({
    schedule: "in_progress",
    operations: [{ state, more }],
  });

  it("counts an expired lease and an overdue reconcile, and no fresh one", async () => {
    const before = await figures();
    await onItsOwnNetwork(
      held("dispatching", { lease_owner: "gone", lease_expires_at: ago(3 * MINUTE) }),
      held("dispatching", { lease_owner: "slow", lease_expires_at: ago(MINUTE) }),
      held("unknown_external_state", { next_check_at: ago(11 * MINUTE) }),
      held("reconciling", {
        next_check_at: ago(9 * MINUTE),
        lease_owner: "live",
        lease_expires_at: ago(-MINUTE),
      }),
    );
    const after = await figures();
    expect(after.map((value, index) => value - (before[index] ?? 0))).toEqual([1, 2, 1]);
  });
});

describe("the jobs that wait", () => {
  it("counts due jobs, and none of the upkeep or of a later time", async () => {
    const owner = db.pool("owner");
    const waiting = async () =>
      Number(
        (await db.pool("app").query("SELECT app.jobs_waiting($1) AS n", [["waiting-upkeep"]])).rows[0].n,
      );
    const before = await waiting();
    for (const [queue, delay] of [
      ["waiting-work", "-1 minute"],
      ["waiting-work", "1 hour"],
      ["waiting-upkeep", "-1 minute"],
    ]) {
      await owner.query('SELECT pgboss.create_queue($1, \'{"policy":"standard"}\')', [queue]);
      await owner.query("INSERT INTO pgboss.job (name, start_after) VALUES ($1, now() + $2::interval)", [
        queue,
        delay,
      ]);
    }
    expect((await waiting()) - before).toBe(1);
  });
});

// One way for admission to pass a due post over, or to take it: what the read says before the run and after it.
type Change = (client: Client, at: { ws: string; post: string; variant: string }) => Promise<unknown>;
const set =
  (sql: string, of: "ws" | "post" | "variant"): Change =>
  (client, at) =>
    client.query(sql, [at[of]]);
const channelIs = (column: string, value: string): Change =>
  set(
    `UPDATE app.channels SET ${column} = '${value}' WHERE id =
       (SELECT channel_id FROM app.post_variants WHERE id = $1)`,
    "variant",
  );
const mediaNotReady = set(
  `UPDATE app.post_versions SET snapshot = jsonb_set(snapshot, '{resolved}',
     jsonb_build_object('media', jsonb_build_object(uuidv7()::text, '{}'::jsonb)))
     WHERE id = (SELECT frozen_version_id FROM app.post_variants WHERE id = $1)`,
  "variant",
);

/** Moves the post into a new paused queue, holding a slot that many hours after its due time. */
const inPausedQueue = (hoursAway: number) =>
  set(
    `WITH q AS (INSERT INTO app.queues (workspace_id, name, tz, paused_at)
       SELECT workspace_id, 'paused', 'UTC', now() FROM app.posts WHERE id = $1 RETURNING id)
     UPDATE app.posts SET queue_id = q.id, queue_slot_at = (SELECT max(v.due_at) FROM app.post_variants v
       WHERE v.post_id = posts.id) + interval '${hoursAway} hours' FROM q WHERE posts.id = $1`,
    "post",
  );

const PASSED: ReadonlyArray<
  readonly [string, Change | null, before: boolean, after: boolean, dueAgo?: number]
> = [
  ["is due and connected", null, true, true],
  ["is held", set("UPDATE app.post_variants SET held_at = now() WHERE id = $1", "variant"), false, false],
  [
    "is held after a restore",
    set("UPDATE app.post_variants SET restore_held_at = now() WHERE id = $1", "variant"),
    false,
    false,
  ],
  [
    "is in a workspace held after a restore",
    set("UPDATE app.workspaces SET restore_hold_at = now() WHERE id = $1", "ws"),
    false,
    false,
  ],
  [
    "is in a workspace that awaits deletion",
    set("UPDATE app.workspaces SET archived_at = now() WHERE id = $1", "ws"),
    false,
    false,
  ],
  ["was deleted", set("UPDATE app.posts SET deleted_at = now() WHERE id = $1", "post"), false, false],
  ["is archived", set("UPDATE app.posts SET status = 'archived' WHERE id = $1", "post"), false, false],
  ["waits for the slot of a paused queue", inPausedQueue(0), false, false],
  ["was moved off the slot of a paused queue", inPausedQueue(24), true, true],
  [
    "is no longer scheduled",
    set("UPDATE app.post_variants SET schedule_state = 'draft' WHERE id = $1", "variant"),
    false,
    false,
  ],
  [
    "is set aside by admission for a while",
    set("UPDATE app.post_variants SET admit_skip_until = now() + interval '1 hour' WHERE id = $1", "variant"),
    true,
    true,
  ],
  ["is for a network no worker serves", channelIs("provider_id", "unserved"), true, true],
  ["is for a disconnected channel", channelIs("connection_state", "disconnected"), true, false],
  ["is for a disabled channel", channelIs("connection_state", "disabled"), true, false],
  ["waits for its media", mediaNotReady, false, false],
  ["waited for its media past its late window", mediaNotReady, true, false, 3 * 3600],
];

/** A database of its own, with the read of the worker and a way to plant one due post and to take it away. */
function overdueWorld() {
  const kit = approvalDb();
  const oldest = async () => {
    // Asked at the database's time, which wrote the due times: this machine's clock may be a moment behind it.
    const [row] = (await kit.pool("worker").query("SELECT app.overdue_oldest(clock_timestamp()) AS s")).rows;
    return row.s === null ? null : Number(row.s);
  };
  const forget = (ws: string) =>
    kit.admin((client) =>
      planting(client, async () => {
        for (const table of ["operations", "post_variants"])
          await client.query(`DELETE FROM app.${table} WHERE workspace_id = $1`, [ws]);
      }),
    );
  const due = (change: Change | null, seconds = 600, approval = false) =>
    kit.admin(async (client) => {
      const ws = await freshWorkspace(client);
      if (approval) {
        await plantPolicy(client, ws);
        await markNeedsApproval(client, ws, U.editor);
      }
      const planted = await plantPost(client, ws, { state: "scheduled", dueInSeconds: -seconds });
      const at = { ws, post: planted.post, variant: planted.variants[0] as string };
      if (change) await planting(client, async () => void (await change(client, at)));
      return at;
    });
  // Whether the read counts the post before admission runs and after it.
  const read = async (seconds: number) => {
    const before = await oldest();
    await kit.admit();
    const after = await oldest();
    for (const value of [before, after]) if (value !== null) expect(value).toBeGreaterThanOrEqual(seconds);
    return [before !== null, after !== null];
  };
  return { kit, oldest, forget, due, read };
}

describe("the oldest post past its time that nothing has taken", () => {
  const { kit, oldest, forget, due, read } = overdueWorld();

  const rows = PASSED.map(
    ([title, change, before, after, ago = 600]) => [title, change, before, after, ago] as const,
  );
  it.each(rows)(
    "counts, as admission does, a post that %s",
    async (_title, change, before, after, seconds) => {
      const { ws } = await due(change, seconds);
      expect(await read(seconds)).toEqual([before, after]);
      await forget(ws);
    },
  );

  it("stops counting a post that admission sends back for approval", async () => {
    const { ws } = await due(null, 600, true);
    expect(await read(600)).toEqual([true, false]);
    await forget(ws);
  });

  it.each([
    ["is waiting to be claimed", "connected", -600, true, false],
    ["is put off by a limit of its network", "connected", 600, false, false],
    ["cannot be claimed while its channel is disconnected", "disconnected", -600, false, false],
    ["cannot be claimed in an archived workspace", "connected", -600, false, true],
  ])("counts an operation that %s", async (_title, connection, attemptIn, counted, archived) => {
    let ws = "";
    await kit.admin((client) =>
      planting(client, async () => {
        const space = await plantSpace(client, randomUUID(), { connection });
        const next = new Date(Date.now() + attemptIn * 1000);
        await plantTarget(client, space, {
          schedule: "in_progress",
          operations: [{ state: "pending", more: { next_attempt_at: next } }],
        });
        ws = space.workspace;
        if (archived) await client.query("UPDATE app.workspaces SET archived_at = now() WHERE id = $1", [ws]);
      }),
    );
    expect((await oldest()) !== null).toBe(counted);
    await forget(ws);
  });
});

const requestsAt = async (at: Date) =>
  (await db.pool("worker").query("SELECT app.request_figures($1) AS f", [at])).rows[0].f;

// One minute of one copy with every request in one band, one of them failed and two refused.
const report = (copy: string, at: Date, total: number, band: number) =>
  withAdminClient(env, db.name, async (admin) => {
    await admin.query(
      `INSERT INTO app.copy_minutes (copy_id, minute, total, failed, refused, bands, mem_peak, mem_limit, new_kills)
       VALUES ($1, $2, $3, 1, 2, array_fill(0, ARRAY[11]), 95, 100, 1)`,
      [copy, new Date(Math.floor(at.getTime() / MINUTE) * MINUTE), total],
    );
    await admin.query("UPDATE app.copy_minutes SET bands[$2] = $3 WHERE copy_id = $1", [copy, band, total]);
  });

type Aged = readonly (readonly [string, number])[];
const MAIL: Aged = [
  ["pending", 1],
  ["sending", 1],
  ["failed", 1],
  ["failed", 25],
  ["sent", 1],
];
const WEBHOOKS: Aged = [
  ["pending", 1],
  ["failed", 1],
  ["failed", 25],
  ["delivered", 1],
];
const MEDIA: Aged = [
  ["uploaded", 1],
  ["processing", 1],
  ["rejected", 1],
  ["rejected", 25],
  ["pending_upload", 1],
];

// Mail, webhooks and media in the states above, each as many hours old, beside one channel to reconnect.
const plantWork = () =>
  withAdminClient(env, db.name, (admin) =>
    planting(admin, async () => {
      const space = await plantSpace(admin, "work", {
        provider: "net-work",
        connection: "revoked_by_provider",
      });
      for (const [state, age] of MAIL)
        await admin.query(
          `INSERT INTO app.email_outbox (id, workspace_id, template, recipient, locale, vars, state, created_at)
           VALUES (uuidv7(), $1, 'work', 'work@example.test', 'en', '{}', $2, $3)`,
          [space.workspace, state, ago(age * HOUR)],
        );
      for (const [status, age] of WEBHOOKS)
        await admin.query(
          `INSERT INTO app.webhook_deliveries (workspace_id, endpoint_id, event_id, event_type, event_created_at,
             version, data, status, attempted_at, next_attempt_at, sequence)
           VALUES ($1, uuidv7(), uuidv7(), 'work', $5, 1, '{}', $2, $3, $4, 1)`,
          [space.workspace, status, ago(age * HOUR), status === "pending" ? NOW : null, NOW],
        );
      for (const [state, age] of MEDIA)
        await admin.query(
          `INSERT INTO app.media_assets (workspace_id, object_key, file_name, state, source, created_by, created_at,
             sha256)
           VALUES ($1, $2, 'work', $3, 'upload', $4, $5, sha256(convert_to($2, 'UTF8')))`,
          [space.workspace, `ws/${space.workspace}/${randomUUID()}`, state, space.author, ago(age * HOUR)],
        );
    }),
  );

describe("the figures of the requests and of the other work", () => {
  it("adds up the copies' minutes over the hour and the day, and says nothing where none reported", async () => {
    // A year ahead, where no other test's minutes are.
    const at = new Date(NOW.getTime() + 365 * DAY);
    expect(await requestsAt(at)).toEqual({ last_hour: null, last_day: null, memory: null, kills_day: null });
    await report("figures-one", ago(-365 * DAY + 2 * MINUTE), 5, 1);
    await report("figures-two", ago(-365 * DAY + 2 * HOUR), 7, 3);
    expect(await requestsAt(at)).toEqual({
      last_hour: { total: 5, failed: 1, refused: 2, bands: [5, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
      last_day: { total: 12, failed: 2, refused: 4, bands: [5, 0, 7, 0, 0, 0, 0, 0, 0, 0, 0] },
      memory: 0.95,
      kills_day: 2,
    });
  });

  it("counts mail, webhooks and media that wait or failed, and channels to reconnect", async () => {
    const work = async () =>
      (await db.pool("app").query("SELECT app.work_figures($1) AS f", [NOW])).rows[0].f;
    const before = await work();
    await plantWork();
    const after = await work();
    const more = (kind: string, what: string) => after[kind][what] - before[kind][what];
    expect([more("mail", "waiting"), more("mail", "failed")]).toEqual([2, 1]);
    expect([more("webhooks", "waiting"), more("webhooks", "failed")]).toEqual([1, 1]);
    expect([more("media", "waiting"), more("media", "failed")]).toEqual([2, 1]);
    expect(after.channels_to_reconnect).toContainEqual({ provider_id: "net-work", total: 1 });
  });
});

describe("the figures of the operator's pages", () => {
  // The third entry is what the answer must hold, so that an empty answer cannot pass for a safe one.
  it.each([
    ["publish_figures($1)", "now", "fixture"],
    ["stuck_figures($1)", "now", null],
    ["overdue_oldest($1)", "now", null],
    ["failing_networks($1)", "now", null],
    ["jobs_waiting($1)", "queues", null],
    ["work_figures($1)", "now", "fixture"],
    ["request_figures($1)", "now", null],
    ["database_figures()", "none", () => db.name],
  ] as const)("%s answers totals, with no workspace, channel, post or person", async (call, given, holds) => {
    const params = given === "now" ? [new Date()] : given === "queues" ? [[]] : [];
    const text = await answer(call, params);
    if (holds !== null) expect(text).toContain(typeof holds === "function" ? holds() : holds);
    for (const value of secret) expect(text).not.toContain(value);
  });

  it("only database_figures reads the statistics of sessions, and returns no query, user or address", async () => {
    const readers = await db.pool("owner").query(
      `SELECT p.proname FROM pg_proc p WHERE p.pronamespace IN ('app'::regnamespace, 'auth'::regnamespace)
         AND p.prosrc ~ 'pg_stat_(activity|replication)' ORDER BY p.proname`,
    );
    expect(readers.rows).toEqual([{ proname: "database_figures" }]);

    const open = new Client({ connectionString: db.url("app") });
    await open.connect();
    try {
      await open.query("BEGIN");
      await open.query("SELECT 'query-of-another-session'");
      const [figures] = (await db.pool("app").query("SELECT * FROM app.database_figures()")).rows;
      const text = JSON.stringify(figures);
      for (const hidden of ["query-of-another-session", "shoutory_app", "127.0.0.1"])
        expect(text).not.toContain(hidden);
      // With the grant the other session's open transaction is seen.
      expect(figures.longest_transaction_seconds).not.toBeNull();
      expect(figures.connections_about).toBe(false);
    } finally {
      await open.end();
    }
  });
});

describe("the sessions of a database", () => {
  it("counts Shoutory's own sessions apart from other programs' by their application name", async () => {
    const sessions = ["shoutory-probe", "another-program"].map(
      (name) => new Client({ connectionString: db.url("app"), application_name: name }),
    );
    await Promise.all(sessions.map((client) => client.connect()));
    try {
      // One transaction reads one snapshot of the sessions, so both reads count the same ones.
      const [figures, expected] = await withAdminClient(env, db.name, async (admin) => {
        await admin.query("BEGIN");
        const own = await admin.query(
          `SELECT count(*) FILTER (WHERE application_name LIKE 'shoutory-%') AS own,
             count(*) FILTER (WHERE application_name NOT LIKE 'shoutory-%') AS other
             FROM pg_stat_activity WHERE backend_type = 'client backend'`,
        );
        const read = await admin.query("SELECT * FROM app.database_figures()");
        await admin.query("COMMIT");
        return [read.rows[0], own.rows[0]];
      });
      expect(Number(expected.own)).toBeGreaterThan(0);
      expect(Number(expected.other)).toBeGreaterThan(0);
      expect([figures.connections_own, figures.connections_other]).toEqual([expected.own, expected.other]);
    } finally {
      await Promise.all(sessions.map((client) => client.end()));
    }
  });

  it("without that grant, says its count is approximate and what it cannot see", async () => {
    const figures = await withAdminClient(env, db.name, async (admin) => {
      // Never committed, so no other session loses the grant.
      await admin.query("BEGIN");
      await admin.query("REVOKE pg_read_all_stats FROM shoutory_definer");
      const [row] = (await admin.query("SELECT * FROM app.database_figures()")).rows;
      await admin.query("ROLLBACK");
      return row;
    });
    expect(figures).toMatchObject({
      connections_about: true,
      longest_transaction_seconds: null,
      standbys: null,
      connections_own: null,
      connections_other: null,
    });
    expect(Number(figures.connections_used)).toBeGreaterThan(0);
    expect(Number(figures.connections_max)).toBeGreaterThan(0);
  });
});
