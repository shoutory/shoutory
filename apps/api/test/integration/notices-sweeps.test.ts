import { randomUUID } from "node:crypto";
import { cloneTemplate, readTestEnv, type TestDatabase, withAdminClient } from "@shoutory/db/testing";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { sendDueNotices } from "../../src/jobs/notices/notices.js";
import { createLogger } from "../../src/logging/logger.js";
import { leaks } from "../support/canary.js";
import { connectChannel } from "../support/ledger-credentials.js";
import { seedWorkspace } from "../support/ledger-seed.js";

// The published notice and the approval reminder: who gets each, when, and what it says.
const env = readTestEnv();
let db: TestDatabase;
let ws: string;
let policy: string;
const channels: string[] = [];
const people = { owner: "", admin: "", editor: "", writer: "", viewer: "", marked: "", asker: "", gone: "" };
type Person = keyof typeof people;
const logger = createLogger({ secrets: [], stream: { write: () => undefined } });
const admin = <T>(run: Parameters<typeof withAdminClient<T>>[2]) => withAdminClient(env, db.name, run);
const rows = (sql: string, params: unknown[] = []) =>
  admin(async (client) => (await client.query(sql, params)).rows);
const run = () => sendDueNotices({ pool: db.pool("worker"), logger });

async function addMember(name: Person, role: string, needsApproval = false): Promise<void> {
  people[name] = randomUUID();
  await rows('INSERT INTO auth."user" (id, name, email, email_verified) VALUES ($1, $2, $3, true)', [
    people[name],
    `sweep-${name}`,
    `${people[name]}@example.test`,
  ]);
  await rows(
    `INSERT INTO app.workspace_members (workspace_id, user_id, role_id, needs_approval)
     VALUES ($1, $2, (SELECT r.id FROM app.roles r WHERE r.workspace_id IS NULL AND r.key = $3), $4)`,
    [ws, people[name], role, needsApproval],
  );
}

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  ws = await admin((client) => seedWorkspace(client));
  people.owner = (
    await rows("SELECT user_id FROM app.workspace_members WHERE workspace_id = $1", [ws])
  )[0]?.user_id;
  await addMember("admin", "admin");
  await addMember("editor", "editor");
  await addMember("writer", "editor");
  await addMember("viewer", "viewer");
  await addMember("marked", "approver", true);
  await addMember("asker", "approver");
  await addMember("gone", "editor");
  for (const account of ["s-one", "s-two", "s-three"])
    channels.push(
      await connectChannel(db.pool("worker"), { workspace: ws, provider: "sweep-provider", account }),
    );
  policy = (
    await rows(
      "INSERT INTO app.approval_policies (workspace_id, deletes_need_approval) VALUES ($1, true) RETURNING id",
      [ws],
    )
  )[0]?.id;
});
afterAll(() => db.drop());

const nameOf = (id: string) => (Object.entries(people).find(([, value]) => value === id) ?? ["nobody"])[0];

type Target = "published" | "scheduled" | "blocked" | "parts" | "unknown" | "held" | "restored";
const STATE: Record<Target, string> = {
  published: "settled",
  scheduled: "scheduled",
  blocked: "in_progress",
  parts: "in_progress",
  unknown: "in_progress",
  // A client's hold leaves the variant scheduled and stamps when it was held.
  held: "scheduled",
  // So does a hold a restore of an older backup sets.
  restored: "scheduled",
};

interface Post {
  by?: Person;
  agent?: boolean;
  text?: string;
  agoMinutes?: number;
}
// An API key a person made: an agent's post names the key, and its person is whoever made it.
async function keyOf(person: string): Promise<string> {
  const made = await rows(
    `INSERT INTO app.api_keys (organization_id, public_id, secret_hmac, name, scopes, never_expires_reason,
       created_by_actor_ref)
     SELECT organization_id, upper(substr(md5($3), 1, 16)), sha256(convert_to($3, 'UTF8')), 'sweep key',
       ARRAY['posts:create'], 'a key planted for a test', $2 FROM app.workspaces WHERE id = $1 RETURNING id`,
    [ws, person, randomUUID()],
  );
  return made[0]?.id as string;
}
async function plantPost(targets: Target[], o: Post = {}): Promise<string> {
  const author = people[o.by ?? "editor"];
  const key = o.agent ? await keyOf(author) : null;
  const [post] = await rows(
    `INSERT INTO app.posts (workspace_id, author_kind, author_id, origin_principal, status)
     VALUES ($1, $2, $3, $4, 'publishing') RETURNING id`,
    [ws, o.agent ? "service" : "user", key ?? author, key],
  );
  const due = new Date(Date.now() - (o.agoMinutes ?? 5) * 60_000);
  for (const [at, target] of targets.entries())
    await rows(
      `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, text, schedule_state, due_at,
         published_at, held_at, restore_held_at)
       VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $7 THEN $6::timestamptz END, CASE WHEN $8 THEN now() END,
         CASE WHEN $9 THEN now() END)`,
      [
        ws,
        post?.id,
        channels[at],
        o.text ?? "Autumn sale opens on Friday",
        STATE[target],
        due,
        // The first part of a thread has gone out while the variant is still in progress.
        target === "published" || target === "parts",
        target === "held",
        target === "restored",
      ],
    );
  return post?.id as string;
}

const publishedNotices = async (post: string) =>
  (
    await rows(
      "SELECT user_id, vars, in_app FROM app.notifications WHERE kind = 'post_published' AND subject_id = $1",
      [post],
    )
  ).map((row) => ({ who: nameOf(row.user_id), vars: row.vars, inApp: row.in_app as boolean }));
const toldAbout = async (post: string) =>
  (await publishedNotices(post)).map((one) => [one.who, one.vars.published, one.vars.channels]);

describe("the published notice", () => {
  it("is one notice for a post on three channels, and none for an unknown outcome", async () => {
    const three = await plantPost(["published", "published", "published"]);
    const unclear = await plantPost(["unknown"], { agoMinutes: 90 });
    await run();
    expect([await toldAbout(three), await toldAbout(unclear)]).toEqual([[["editor", 3, 3]], []]);
  });

  it("is off by default and goes to the author alone, to no mail and no chat", async () => {
    const post = await plantPost(["published"]);
    await run();
    expect((await publishedNotices(post)).map((one) => [one.who, one.inApp])).toEqual([["editor", false]]);
    const mail = await rows("SELECT 1 FROM app.email_outbox WHERE template = 'post_published'");
    const chat = await rows("SELECT 1 FROM app.notification_deliveries WHERE kind = 'post_published'");
    expect([mail.length, chat.length]).toEqual([0, 0]);
  });

  it("goes to the person behind the agent that wrote the post", async () => {
    const post = await plantPost(["published"], { by: "writer", agent: true });
    await run();
    expect(await toldAbout(post)).toEqual([["writer", 1, 1]]);
  });
});

describe("when the published notice is sent", () => {
  it.each(["scheduled", "blocked", "parts"] as const)(
    "waits for a sibling still %s, then is sent once",
    async (state) => {
      const post = await plantPost(["published", state]);
      await run();
      const before = await toldAbout(post);
      await rows(
        `UPDATE app.post_variants SET schedule_state = 'settled', published_at = due_at
         WHERE post_id = $1 AND schedule_state <> 'settled'`,
        [post],
      );
      await run();
      await run();
      expect([before, await toldAbout(post)]).toEqual([[], [["editor", 2, 2]]]);
    },
  );

  it("is sent an hour after the last publish though a sibling is still unclear", async () => {
    const late = await plantPost(["published", "unknown"], { agoMinutes: 90 });
    const early = await plantPost(["published", "unknown"], { agoMinutes: 30 });
    await run();
    expect([await toldAbout(late), await toldAbout(early)]).toEqual([[["editor", 1, 2]], []]);
  });

  it("gives one app item and one mail to a member who switched the group on", async () => {
    const turn = (channel: string) =>
      rows(
        `INSERT INTO app.notification_preferences (workspace_id, member_id, event_type, channel, enabled)
         SELECT workspace_id, id, 'published', $3, true FROM app.workspace_members
         WHERE workspace_id = $1 AND user_id = $2`,
        [ws, people.writer, channel],
      );
    await turn("in_app");
    await turn("email");
    const post = await plantPost(["published"], { by: "writer" });
    await run();
    await run();
    const mail = await rows("SELECT recipient FROM app.email_outbox WHERE template = 'post_published'");
    await rows("DELETE FROM app.notification_preferences WHERE workspace_id = $1", [ws]);
    expect([(await publishedNotices(post)).map((one) => one.inApp), mail]).toEqual([
      [true],
      [{ recipient: `${people.writer}@example.test` }],
    ]);
  });

  it("is not sent for a deleted post or an archived workspace", async () => {
    const deleted = await plantPost(["published"]);
    await rows("UPDATE app.posts SET deleted_at = now() WHERE id = $1", [deleted]);
    await run();
    const archived = await plantPost(["published"]);
    await rows("UPDATE app.workspaces SET archived_at = now() WHERE id = $1", [ws]);
    await run();
    const kept = [await toldAbout(deleted), await toldAbout(archived)];
    await rows("UPDATE app.workspaces SET archived_at = NULL WHERE id = $1", [ws]);
    expect(kept).toEqual([[], []]);
  });
});

describe("the published notice beside a hold, a lost seat and a second sweep", () => {
  it("does not wait for a post a client holds, and counts its channel", async () => {
    const post = await plantPost(["published", "published", "held"]);
    await run();
    expect(await toldAbout(post)).toEqual([["editor", 2, 3]]);
  });

  it("does not wait for a target a restore holds, and counts its channel", async () => {
    const post = await plantPost(["published", "restored"]);
    await run();
    expect(await toldAbout(post)).toEqual([["editor", 1, 2]]);
  });

  // Every role holds posts.view, so a member loses it only with their seat.
  it.each([
    [
      "lost their seat",
      "UPDATE app.workspace_members SET status = $3 WHERE workspace_id = $1 AND user_id = $2",
      "suspended",
      "active",
    ],
    [
      "has a suspended account",
      `UPDATE auth."user" SET suspended_at = $3 WHERE $1::uuid IS NOT NULL AND id = $2`,
      new Date(),
      null,
    ],
  ])("goes to nobody where the author %s", async (_name, sql, lose, restore) => {
    const lost = await plantPost(["published"], { by: "gone" });
    const kept = await plantPost(["published"]);
    await rows(sql, [ws, people.gone, lose]);
    await run();
    await rows(sql, [ws, people.gone, restore]);
    expect([await toldAbout(lost), await toldAbout(kept)]).toEqual([[], [["editor", 1, 1]]]);
  });
});

describe("the published notice beside a broken thread and a full batch", () => {
  it("does not count a channel whose thread broke after its first part", async () => {
    const post = await plantPost(["published", "published"]);
    await admin(async (client) => {
      await client.query("SET session_replication_role = replica");
      for (const [part, state] of [
        [0, "published"],
        [1, "failed"],
      ])
        await client.query(
          `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state,
             effect, part_index, fencing_token, last_actor, due_at, lateness_deadline, idempotency_marker,
             requested_by)
           SELECT v.workspace_id, v.id, v.channel_id, 'sweep-provider', 'publish.sweep-provider', 'publish', $3,
             'none', $4, 1, 'S', now(), now() + interval '2 hours', $5, $6
           FROM app.post_variants AS v WHERE v.post_id = $1 AND v.channel_id = $2`,
          [post, channels[1], state, part, randomUUID(), people.editor],
        );
    });
    await run();
    expect(await toldAbout(post)).toEqual([["editor", 1, 2]]);
  });

  it("reaches a new post past two hundred that nobody can be told of", async () => {
    await rows(
      `WITH old AS (
         INSERT INTO app.posts (workspace_id, author_kind, author_id, status)
         SELECT $1, 'user', $3, 'published' FROM generate_series(1, 200) RETURNING id)
       INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, due_at, published_at)
       SELECT $1, id, $2, 'settled', now() - interval '2 hours', now() - interval '2 hours' FROM old`,
      [ws, channels[0], people.gone],
    );
    const suspend = 'UPDATE auth."user" SET suspended_at = $2 WHERE id = $1';
    await rows(suspend, [people.gone, new Date()]);
    const post = await plantPost(["published"]);
    await run();
    await rows(suspend, [people.gone, null]);
    await rows("UPDATE app.posts SET deleted_at = now() WHERE author_id = $1", [people.gone]);
    expect(await toldAbout(post)).toEqual([["editor", 1, 1]]);
  });
});

describe("one tick and the published posts", () => {
  it("tells more posts than one look holds", async () => {
    const posts = (
      await rows(
        `WITH due AS (
           INSERT INTO app.posts (workspace_id, author_kind, author_id, status)
           SELECT $1, 'user', $3, 'published' FROM generate_series(1, 501) RETURNING id),
         targets AS (
           INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, due_at, published_at)
           SELECT $1, id, $2, 'settled', now() - interval '2 hours', now() - interval '2 hours' FROM due)
         SELECT id FROM due`,
        [ws, channels[0], people.editor],
      )
    ).map((row) => row.id);
    await run();
    const [told] = await rows(
      "SELECT count(*)::int AS n FROM app.notifications WHERE kind = 'post_published' AND subject_id = ANY ($1)",
      [posts],
    );
    expect(told?.n).toBe(501);
  }, 60_000);

  // The look is replaced by one that always names something, and counts how often it is asked.
  it("looks at them ten times at most", async () => {
    const [look] = await rows(
      "SELECT pg_get_functiondef('app.notice_candidates(text, integer)'::regprocedure) AS def",
    );
    await rows("CREATE SEQUENCE public.published_looks");
    await rows("GRANT USAGE ON SEQUENCE public.published_looks TO PUBLIC");
    await rows(`CREATE OR REPLACE FUNCTION app.notice_candidates(p_kind text, p_limit integer)
      RETURNS TABLE(kind text, workspace_id uuid, subject_id uuid, level text, step integer, vars jsonb)
      LANGUAGE sql SECURITY DEFINER AS $$
        SELECT p_kind, '${ws}'::uuid, gen_random_uuid(), 'once', 0, '{}'::jsonb
        WHERE CASE WHEN p_kind = 'post_published' THEN nextval('public.published_looks') > 0 ELSE false END $$`);
    try {
      await run();
      const [asked] = await rows("SELECT last_value::int AS n FROM public.published_looks");
      expect(asked?.n).toBe(10);
    } finally {
      await rows(look?.def);
      await rows("DROP SEQUENCE public.published_looks");
    }
  });
});

// Each target keeps the time it is next looked at; these rows move that time back instead of waiting for it.
const lookAgain = (post: string) =>
  rows(
    `UPDATE app.post_variants SET notice_next_at = now() - interval '1 second'
     WHERE post_id = $1 AND published_at IS NOT NULL AND notice_next_at IS DISTINCT FROM 'infinity'`,
    [post],
  );
const doneTargets = async (post: string) =>
  (
    await rows("SELECT notice_next_at = 'infinity' AS done FROM app.post_variants WHERE post_id = $1", [post])
  ).filter((row) => row.done === true).length;

async function breakNoticesOf(post: string): Promise<() => Promise<unknown>> {
  await rows(`CREATE FUNCTION public.broken_notice() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.subject_id = '${post}' THEN RAISE EXCEPTION 'broken'; END IF; RETURN NEW; END $$`);
  await rows(
    "CREATE TRIGGER broken_notice BEFORE INSERT ON app.notifications FOR EACH ROW EXECUTE FUNCTION public.broken_notice()",
  );
  return () => rows("DROP FUNCTION public.broken_notice() CASCADE");
}

describe("the published notice beside the time each target is next looked at", () => {
  it("is told by a look a minute after a notice that failed, and holds nobody back", async () => {
    const broken = await plantPost(["published"]);
    const fine = await plantPost(["published"]);
    const mend = await breakNoticesOf(broken);
    await run();
    const first = [await toldAbout(broken), await toldAbout(fine)];
    await mend();
    await run();
    const atOnce = await toldAbout(broken);
    await lookAgain(broken);
    await run();
    expect([first, atOnce, await toldAbout(broken)]).toEqual([
      [[], [["editor", 1, 1]]],
      [],
      [["editor", 1, 1]],
    ]);
  });

  it("keeps looking at a post a sibling holds up, and tells it an hour after the publish at the latest", async () => {
    const post = await plantPost(["published", "unknown"], { agoMinutes: 30 });
    await run();
    const early = [await toldAbout(post), await doneTargets(post)];
    await rows(
      "UPDATE app.post_variants SET published_at = published_at - interval '31 minutes' WHERE post_id = $1",
      [post],
    );
    await lookAgain(post);
    await run();
    expect([early, await toldAbout(post), await doneTargets(post)]).toEqual([[[], 0], [["editor", 1, 2]], 1]);
  });

  it("makes no second notice for a target that goes out after its post was told", async () => {
    const post = await plantPost(["published", "unknown"], { agoMinutes: 90 });
    await run();
    await rows(
      `UPDATE app.post_variants SET schedule_state = 'settled', published_at = due_at
       WHERE post_id = $1 AND published_at IS NULL`,
      [post],
    );
    await run();
    expect([await toldAbout(post), await doneTargets(post)]).toEqual([[["editor", 1, 2]], 2]);
  });
});

describe("what the published notice holds", () => {
  it("is sent once by two sweeps at the same time", async () => {
    const post = await plantPost(["published"]);
    await Promise.all([run(), run()]);
    expect(await publishedNotices(post)).toHaveLength(1);
  });

  it("names the post by its opening words, and holds no token or raw error", async () => {
    const text = `Winter hours ${"and many more words ".repeat(20)}the-very-end`;
    const post = await plantPost(["published"], { text });
    await run();
    const [notice] = await publishedNotices(post);
    expect(notice?.vars.name).toMatch(/^Winter hours and many/);
    expect(notice?.vars.name.length).toBeLessThanOrEqual(128);
    expect(leaks(JSON.stringify(notice), ["the-very-end", "42:tg-test", "Unauthorized"])).toEqual([]);
  });
});

interface Request {
  madeAgo: string;
  dueIn: string;
  state?: string;
  unscheduled?: boolean;
  approvers?: Person[];
  needed?: number;
}
// A request at its first step, written by the marked member and sent in by the asker: neither may decide it.
async function plantRequest(o: Request): Promise<string> {
  const post = (
    await rows(
      `INSERT INTO app.posts (workspace_id, author_kind, author_id, status, approval_asked_by)
       VALUES ($1, 'user', $2, 'in_review', $3) RETURNING id`,
      [ws, people.marked, people.asker],
    )
  )[0]?.id as string;
  const version = (
    await rows(
      `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
       VALUES ($1, $2, 1, 'scheduled', '{}'::jsonb, decode(repeat('ab', 32), 'hex'), $3) RETURNING id`,
      [ws, post, people.marked],
    )
  )[0]?.id as string;
  const [variant] = await rows(
    `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, due_at)
     VALUES ($1, $2, $3, $4, CASE WHEN $5::text IS NOT NULL THEN now() + $5::interval END) RETURNING id`,
    [ws, post, channels[0], o.unscheduled ? "draft" : "needs_approval", o.unscheduled ? null : o.dueIn],
  );
  const approvers = o.approvers?.map((name) => people[name]) ?? [people.admin, people.marked, people.asker];
  const plan = [{ step_no: 1, kind: "members", min_approvals: o.needed ?? 1, approvers }];
  const made = await rows(
    `INSERT INTO app.approval_requests (workspace_id, post_id, version_id, kind, policy_id, policy_version,
       step_plan, state, variant_fingerprints, requested_by, created_at)
     VALUES ($1, $2, $3, 'publish', $4, 1, $5::jsonb, $6, jsonb_build_object($9::text, 'print'), $7,
       now() - $8::interval) RETURNING id`,
    [
      ws,
      post,
      version,
      policy,
      JSON.stringify(plan),
      o.state ?? "open",
      people.marked,
      o.madeAgo,
      variant?.id,
    ],
  );
  return made[0]?.id as string;
}
const reminded = async (request: string) =>
  (
    await rows("SELECT user_id FROM app.notifications WHERE kind = 'approval_reminder' AND subject_id = $1", [
      request,
    ])
  ).map((row) => nameOf(row.user_id));

const DUE: Request = { madeAgo: "10 days", dueIn: "23 hours" };

describe("the reminder of a request that still waits", () => {
  it.each([
    ["comes a day before a post asked for long ago", DUE, ["admin"]],
    ["waits while more than a day is left", { madeAgo: "10 days", dueIn: "25 hours" }, []],
    [
      "comes at half the time where that is under a day",
      { madeAgo: "2 hours", dueIn: "50 minutes" },
      ["admin"],
    ],
    ["waits until half the time has passed", { madeAgo: "10 minutes", dueIn: "50 minutes" }, []],
  ])("%s, once, and never to a barred or marked author", async (_name, request, who) => {
    const made = await plantRequest(request);
    const control = await plantRequest(DUE);
    await run();
    await run();
    expect([await reminded(made), await reminded(control)]).toEqual([who, ["admin"]]);
  });

  it.each([
    ["already decided", { ...DUE, state: "approved" }],
    ["replaced by another", { ...DUE, state: "invalidated" }],
    ["whose post was unscheduled", { ...DUE, unscheduled: true }],
  ])("is not sent for a request %s", async (_name, request) => {
    const made = await plantRequest(request);
    const control = await plantRequest(DUE);
    await run();
    expect([await reminded(made), await reminded(control)]).toEqual([[], ["admin"]]);
  });
});

describe("how often the reminder comes, and to whom", () => {
  it("is sent once by two sweeps at the same time", async () => {
    const made = await plantRequest(DUE);
    await Promise.all([run(), run()]);
    expect(await reminded(made)).toEqual(["admin"]);
  });

  it("takes its time from the targets the request covers, not from a failed sibling", async () => {
    const made = await plantRequest(DUE);
    await rows(
      `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, due_at)
       SELECT workspace_id, post_id, $2, 'settled', now() - interval '1 day'
       FROM app.approval_requests WHERE id = $1`,
      [made, channels[1]],
    );
    await run();
    expect(await reminded(made)).toEqual(["admin"]);
  });

  it("is not sent to someone who has already decided", async () => {
    const made = await plantRequest({ ...DUE, approvers: ["admin", "asker", "editor"], needed: 2 });
    await rows(
      `INSERT INTO app.approval_decisions (id, workspace_id, request_id, step_no, decider_kind, decider_id, decision,
         cycle) VALUES (uuidv7(), $1, $2, 1, 'member', $3, 'approve', 0)`,
      [ws, made, people.admin],
    );
    await run();
    expect(await reminded(made)).toEqual(["editor"]);
  });

  it("is one per request: a later step is not reminded again", async () => {
    const made = await plantRequest(DUE);
    await run();
    await rows(
      `UPDATE app.approval_requests SET current_step = 2,
         step_plan = step_plan || jsonb_build_array(jsonb_build_object('step_no', 2, 'kind', 'members',
           'min_approvals', 1, 'approvers', jsonb_build_array($2::uuid)))
       WHERE id = $1`,
      [made, people.editor],
    );
    await run();
    expect(await reminded(made)).toEqual(["admin"]);
  });
});

describe("the reminder past a full batch", () => {
  it("reaches a new request past two hundred that nobody can decide", async () => {
    // Older and due sooner than the one that follows, and their only approver is not a member.
    await rows(
      `WITH old AS (
         INSERT INTO app.posts (workspace_id, author_kind, author_id, status)
         SELECT $1, 'user', $2, 'in_review' FROM generate_series(1, 200) RETURNING id),
       versions AS (
         INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
         SELECT $1, id, 1, 'scheduled', '{}'::jsonb, decode(repeat('ab', 32), 'hex'), $2 FROM old
         RETURNING id, post_id),
       targets AS (
         INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, due_at)
         SELECT $1, post_id, $3, 'needs_approval', now() + interval '1 hour' FROM versions RETURNING id, post_id)
       INSERT INTO app.approval_requests (workspace_id, post_id, version_id, kind, policy_id, policy_version,
         step_plan, variant_fingerprints, requested_by, created_at)
       SELECT $1, t.post_id, v.id, 'publish', $4, 1, jsonb_build_array(jsonb_build_object('step_no', 1,
           'kind', 'members', 'min_approvals', 1, 'approvers', jsonb_build_array(uuidv7()))),
         jsonb_build_object(t.id::text, 'print'), $2, now() - interval '10 days'
       FROM targets AS t JOIN versions AS v ON v.post_id = t.post_id`,
      [ws, people.marked, channels[0], policy],
    );
    const made = await plantRequest(DUE);
    await run();
    expect(await reminded(made)).toEqual(["admin"]);
  });
});
