import { randomUUID } from "node:crypto";
import { withScope } from "@shoutory/db/context/scope";
import { withSystem } from "@shoutory/db/context/system";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ContextPart, readWorkspaceContext } from "../../src/context/workspace-context.js";
import { inJob, sqlOf } from "../../src/jobs/ledger/held.js";
import { plantOperation, plantPost, startWorld, type World } from "../support/public-posts-world.js";
import { sendAgainThenProve } from "../support/stopped-send.js";
import { addWorkspaceMember, seedChannel, seedWorkspace } from "../support/tenancy.js";

const NOW = new Date("2026-03-04T10:00:00Z");
const ALL: ReadonlySet<ContextPart> = new Set([
  "channels",
  "queues",
  "approvals",
  "needs_a_person",
  "labels",
  "campaigns",
  "outcomes",
  "notes",
  "attention",
]);
const manifest = manifestSchema.parse(fixtureOAuthManifest);
const providers = { fixture_oauth: { manifest } };

let w: World;
beforeAll(async () => {
  w = await startWorld();
}, 120_000);
afterAll(() => w.fx.close());

// A workspace of its own, so a case sees only what it seeds.
async function fresh() {
  const workspace = await seedWorkspace(w.fx, w.org);
  await addWorkspaceMember(w.fx, workspace, w.owner.id, "owner");
  await addWorkspaceMember(w.fx, workspace, w.editor.id, "editor");
  const channel = await seedChannel(w.fx, workspace, "connected", `channel-${randomUUID()}`, "fixture_oauth");
  return { workspace, channel };
}

async function read(workspace: string, parts: ReadonlySet<ContextPart> = ALL) {
  const answer = await withScope(
    w.fx.db.pool("app"),
    w.owner.id,
    { target: workspace, write: false, permission: "posts.view" },
    (tx, scope) => readWorkspaceContext(tx, scope, NOW, parts, providers),
  );
  if (!answer.ok) throw new Error(`the context was refused: ${answer.denial}`);
  return answer.value;
}

// The post's one channel keeps the frozen words; a later version, the post's current one, says something else.
const editAfterScheduling = (post: string, version: string) =>
  w.fx.admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    const words = (id: string, text: string) =>
      client.query(
        "UPDATE app.post_versions SET snapshot = jsonb_set(snapshot, '{draft,variants,0,text}', to_jsonb($2::text)) WHERE id = $1",
        [id, text],
      );
    await words(version, "the frozen words");
    const later = await client.query(
      `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
       SELECT workspace_id, post_id, version_no + 1, kind, snapshot, snapshot_hash, created_by
       FROM app.post_versions WHERE id = $1 RETURNING id`,
      [version],
    );
    await words(later.rows[0].id as string, "the words since");
    await client.query(
      "UPDATE app.posts SET current_version_id = $2, status = 'needs_attention' WHERE id = $1",
      [post, later.rows[0].id],
    );
    await client.query(
      "UPDATE app.post_variants SET schedule_state = 'scheduled', frozen_version_id = $2 WHERE post_id = $1",
      [post, version],
    );
    await client.query("COMMIT");
  });

describe("posts that need a person: the post state and an operation are each enough", () => {
  it.each([
    ["a failed post", "failed", null, true],
    ["a post held as needs attention", "needs_attention", null, true],
    ["a scheduled post whose send needs_human", "scheduled", "needs_human", true],
    ["a published post whose send is unknown_external_state", "published", "unknown_external_state", true],
    ["a scheduled post with a send in flight", "scheduled", "processing", false],
    ["a published post with a settled send", "published", "published", false],
  ])("%s", async (_name, status, operation, listed) => {
    const { workspace, channel } = await fresh();
    const planted = await plantPost(w, "draft", { workspace, channel, author: w.editor });
    await w.fx.admin((client) =>
      client.query("UPDATE app.posts SET status = $2 WHERE id = $1", [planted.post, status]),
    );
    if (operation !== null) await plantOperation(w, planted, channel, operation);
    const context = await read(workspace);
    expect((context.needs_a_person ?? []).some((post) => post.post_id === planted.post)).toBe(listed);
    expect((context.attention ?? []).some((entry) => entry.subject.id === planted.post)).toBe(listed);
  });

  it("titles an edited scheduled post by the text that goes out", async () => {
    const { workspace, channel } = await fresh();
    const planted = await plantPost(w, "draft", { workspace, channel, author: w.editor });
    await editAfterScheduling(planted.post, planted.version);
    const listed = (await read(workspace)).needs_a_person?.find((post) => post.post_id === planted.post);
    expect(listed?.title).toBe("the frozen words");
  });

  it("looks at the latest send of a target only: an older needs_human one does not count", async () => {
    const { workspace, channel } = await fresh();
    const planted = await plantPost(w, "draft", { workspace, channel, author: w.editor });
    await plantOperation(w, planted, channel, "needs_human");
    await plantOperation(w, planted, channel, "published");
    const context = await read(workspace);
    expect((context.needs_a_person ?? []).map((post) => post.post_id)).not.toContain(planted.post);
  });
});

describe("leaving a missed thread part ends its reminder", () => {
  it("takes the post off the list of what needs a person, and no notice scan names the part", async () => {
    const { workspace, channel } = await fresh();
    const planted = await plantPost(w, "draft", { workspace, channel, author: w.editor });
    await plantOperation(w, planted, channel, "published");
    const part = await plantOperation(w, planted, channel, "pending");
    await w.fx.admin(async (client) => {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(
        "UPDATE app.operations SET state = 'missed', effect = 'none', part_index = 1 WHERE id = $1",
        [part],
      );
      await client.query("UPDATE app.post_variants SET schedule_state = 'settled' WHERE id = $1", [
        planted.variant,
      ]);
      await client.query("UPDATE app.posts SET status = 'partially_published' WHERE id = $1", [planted.post]);
      await client.query("COMMIT");
    });
    const listed = async () =>
      ((await read(workspace)).needs_a_person ?? []).some((post) => post.post_id === planted.post);
    expect(await listed()).toBe(true);
    await withScope(
      w.fx.db.pool("app"),
      w.owner.id,
      { target: workspace, write: true, permission: "publish.resolve" },
      (tx) => tx.query("SELECT * FROM app.resolve_operation($1, $2, 'drop', '{}'::jsonb)", [workspace, part]),
    );
    expect(await listed()).toBe(false);
    const reminded = await withSystem(w.fx.db.pool("worker"), "ledger", (tx) =>
      tx.query<{ subject_id: string }>(
        `SELECT subject_id FROM app.notice_candidates('needs_human', 500)
         UNION ALL SELECT subject_id FROM app.notice_candidates('unverified', 500)`,
      ),
    );
    expect(reminded.rows.map((row) => row.subject_id)).not.toContain(part);
  });
});

describe("the words to avoid and the team's notes", () => {
  it("gives the workspace's words as data and leaves the notes as the one record of its voice", async () => {
    const { workspace } = await fresh();
    await w.fx.admin(async (client) => {
      await client.query("INSERT INTO app.brand_kits (workspace_id, banned_words) VALUES ($1, '{cheap}')", [
        workspace,
      ]);
      await client.query(
        "INSERT INTO app.workspace_notes (workspace_id, body, version) VALUES ($1, 'Write warmly.', 2)",
        [workspace],
      );
    });
    const context = await read(workspace, new Set(["notes", "brand_kit"]));
    expect(context.brand_kit).toEqual({ banned_words: ["cheap"], version: 1 });
    expect(context.notes).toEqual({ text: "Write warmly.", version: 2 });
  });
});

describe("the send that speaks for a target", () => {
  it("passes over a later send that was stopped because the post is already out", async () => {
    const { workspace, channel } = await fresh();
    const planted = await plantPost(w, "scheduled", { workspace, channel, author: w.editor });
    const op = await plantOperation(w, planted, channel, "needs_human");
    await w.fx.admin(async (client) => {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query("UPDATE app.operations SET effect = 'possible' WHERE id = $1", [op]);
      await client.query("UPDATE app.post_variants SET schedule_state = 'in_progress' WHERE id = $1", [
        planted.variant,
      ]);
      await client.query("COMMIT");
    });
    await sendAgainThenProve(w.fx, w.owner.cookie, { workspace, op });
    await inJob(w.fx.db.pool("worker"), workspace, (tx) =>
      sqlOf(tx)("SELECT * FROM app.record_evidence($1, $2, 'verified', 'read_back', 'post', $3::jsonb)", [
        workspace,
        op,
        JSON.stringify({ source: "fixture", external_id: "read-back-1" }),
      ]),
    );
    const told = (await read(workspace)).outcomes?.find((post) => post.post_id === planted.post);
    expect(told?.next_step).toContain("live and confirmed");
  });
});

describe("a post nobody can approve", () => {
  it.each([
    ["its newest request ended for that", "publish", ["no_eligible_approver"], "needs_approval", true],
    ["its newest request is open", "publish", ["open"], "needs_approval", false],
    ["no channel of it waits any more", "publish", ["no_eligible_approver"], "draft", false],
    ["its edit request ended for that", "edit", ["no_eligible_approver"], "settled", true],
    ["its delete request ended for that", "delete", ["no_eligible_approver"], "settled", true],
    ["a newer edit request took its place", "edit", ["no_eligible_approver", "open"], "settled", false],
  ])("is on the attention list while %s", async (_name, kind, states, variant, listed) => {
    const { workspace, channel } = await fresh();
    const planted = await plantPost(w, "draft", { workspace, channel, author: w.editor });
    await w.fx.admin(async (client) => {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query("UPDATE app.post_variants SET schedule_state = $2 WHERE post_id = $1", [
        planted.post,
        variant,
      ]);
      for (const state of states)
        await client.query(
          `INSERT INTO app.approval_requests (workspace_id, post_id, version_id, kind, policy_id, policy_version,
             step_plan, state, variant_fingerprints, requested_by)
           SELECT p.workspace_id, p.id, p.current_version_id, $3, gen_random_uuid(), 1, '[]', $2, '{}', p.author_id
           FROM app.posts AS p WHERE p.id = $1`,
          [planted.post, state, kind],
        );
      await client.query("COMMIT");
    });
    const context = await read(workspace);
    const told = (context.attention ?? []).filter((item) => item.event === "approval.nobody_can_decide");
    expect(told.map((item) => item.subject.id)).toEqual(listed ? [planted.post] : []);
  });

  it.each(["edit", "delete"])("leaves the list once the %s goes through after all", async (kind) => {
    const { workspace, channel } = await fresh();
    const planted = await plantPost(w, "draft", { workspace, channel, author: w.editor });
    await w.fx.admin(async (client) => {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(
        `INSERT INTO app.approval_requests (workspace_id, post_id, version_id, kind, policy_id, policy_version,
           step_plan, state, variant_fingerprints, requested_by)
         SELECT p.workspace_id, p.id, p.current_version_id, $2, gen_random_uuid(), 1, '[]',
           'no_eligible_approver', '{}', p.author_id FROM app.posts AS p WHERE p.id = $1`,
        [planted.post, kind],
      );
      await client.query("COMMIT");
    });
    const sent = await plantOperation(w, planted, channel, "published");
    await w.fx.admin((client) =>
      client.query("UPDATE app.operations SET kind = $2 WHERE id = $1", [sent, kind]),
    );
    const context = await read(workspace);
    expect((context.attention ?? []).map((item) => item.event)).not.toContain("approval.nobody_can_decide");
  });
});

describe("outcomes of what the network accepted", () => {
  it.each([
    ["with a read-back on its send", true, "present", "published", 1],
    ["with a receipt only", false, "present", "published", 1],
    ["then removed from the network", true, "removed_at_provider", "removed", 0],
  ])("a published post %s is %s", async (_name, readBack, presence, outcome, count) => {
    const { workspace, channel } = await fresh();
    const planted = await plantPost(w, "draft", { workspace, channel, author: w.editor });
    await w.fx.admin((client) =>
      client.query("UPDATE app.posts SET status = 'published' WHERE id = $1", [planted.post]),
    );
    const operation = await plantOperation(w, planted, channel, "published");
    await w.fx.admin((client) =>
      client.query("UPDATE app.post_variants SET published_at = now(), presence = $2 WHERE id = $1", [
        planted.variant,
        presence,
      ]),
    );
    if (readBack) {
      await w.fx.admin((client) =>
        client.query(
          `INSERT INTO app.operation_evidence (workspace_id, operation_id, kind, level, outcome_kind, external_id, source)
           VALUES ($1, $2, 'verified', 'read_back', 'post', 'remote-ctx', 'adapter')`,
          [workspace, operation],
        ),
      );
    }
    const [entry] = (await read(workspace)).outcomes ?? [];
    expect([entry?.post_id, entry?.outcome, entry?.published, entry?.targets]).toEqual([
      planted.post,
      outcome,
      count,
      1,
    ]);
  });
});

describe("the last outcomes are ordered by when a post was published", () => {
  it("puts the post published later first, whatever was edited last, and times it by its publish", async () => {
    const { workspace, channel } = await fresh();
    const plant = async (settled: string, edited: string) => {
      const planted = await plantPost(w, "draft", { workspace, channel, author: w.editor });
      const operation = await plantOperation(w, planted, channel, "published");
      await w.fx.admin(async (client) => {
        await client.query("UPDATE app.operations SET settled_at = $2 WHERE id = $1", [operation, settled]);
        await client.query("UPDATE app.posts SET status = 'published', updated_at = $2 WHERE id = $1", [
          planted.post,
          edited,
        ]);
      });
      return planted.post;
    };
    const earlier = await plant("2026-03-01T08:00:00Z", "2026-03-04T08:00:00Z");
    const later = await plant("2026-03-03T08:00:00Z", "2026-03-02T08:00:00Z");
    const outcomes = (await read(workspace)).outcomes ?? [];
    expect(outcomes.map((entry) => [entry.post_id, entry.at])).toEqual([
      [later, "2026-03-03T08:00:00.000Z"],
      [earlier, "2026-03-01T08:00:00.000Z"],
    ]);
  });
});

describe("every list is bounded and a post title is cut at 140 characters", () => {
  it("cuts a long first line at 140 code points and keeps an emoji whole", async () => {
    const { workspace, channel } = await fresh();
    const planted = await plantPost(w, "draft", { workspace, channel, author: w.editor });
    const long = `${"😀".repeat(100)}${"x".repeat(100)}`;
    await w.fx.admin(async (client) => {
      await client.query(
        "UPDATE app.post_versions SET snapshot = jsonb_set(snapshot, '{draft,variants,0,text}', to_jsonb($2::text)) WHERE id = $1",
        [planted.version, long],
      );
      await client.query("UPDATE app.posts SET status = 'failed' WHERE id = $1", [planted.post]);
    });
    const [entry] = (await read(workspace)).needs_a_person ?? [];
    expect(Array.from(entry?.title ?? "")).toHaveLength(140);
    expect(entry?.title).toBe(Array.from(long).slice(0, 140).join(""));
  });

  it("keeps 50 labels, 20 outcomes and 20 people-needed posts and says which lists were cut", async () => {
    const { workspace, channel } = await fresh();
    await w.fx.admin(async (client) => {
      await client.query(
        "INSERT INTO app.labels (workspace_id, name, colour) SELECT $1, 'label-' || n, 'blue' FROM generate_series(1, 55) n",
        [workspace],
      );
    });
    for (let index = 0; index < 22; index++) {
      const planted = await plantPost(w, "draft", { workspace, channel, author: w.editor });
      await w.fx.admin((client) =>
        client.query("UPDATE app.posts SET status = 'failed' WHERE id = $1", [planted.post]),
      );
    }
    const context = await read(workspace);
    expect([context.labels?.length, context.outcomes?.length, context.needs_a_person?.length]).toEqual([
      50, 20, 20,
    ]);
    expect([...(context.truncated ?? [])].sort()).toEqual(["labels", "needs_a_person", "outcomes"]);
  });
});

describe("channels carry the limits their manifest declares", () => {
  it("answers each limit by name from the manifest of the channel's network", async () => {
    const { workspace } = await fresh();
    const [entry] = (await read(workspace)).channels ?? [];
    const declared = Object.fromEntries(
      Object.entries(manifest.limits).map(([name, limit]) => [name, limit.value]),
    );
    expect(entry?.network).toBe("fixture_oauth");
    expect(entry?.limits).toEqual(declared);
    expect(Object.keys(declared).length).toBeGreaterThan(0);
  });

  it("answers an empty limits list for a network the registry no longer holds", async () => {
    const { workspace } = await fresh();
    await seedChannel(w.fx, workspace, "connected", "gone-network", "retired_network");
    const entry = ((await read(workspace)).channels ?? []).find(
      (channel) => channel.network === "retired_network",
    );
    expect(entry?.limits).toEqual({});
  });
});

describe("queue claims are read per queue, so a busy workspace never invents an empty day", () => {
  it("finds the claim of a listed queue although 2,100 other queues hold claims in the same week", async () => {
    const { workspace, channel } = await fresh();
    const mine = await plantPost(w, "draft", { workspace, channel, author: w.editor });
    const other = await plantPost(w, "draft", { workspace, channel, author: w.editor });
    await w.fx.admin((client) =>
      client.query(
        `WITH crowd AS (INSERT INTO app.queues (workspace_id, name, tz)
           SELECT $1, 'zzz-queue', 'UTC' FROM generate_series(1, 2100) RETURNING id)
         INSERT INTO app.queue_slot_claims (workspace_id, queue_id, slot_at, post_id)
         SELECT $1, id, '2026-03-05T09:00:00Z', $2 FROM crowd`,
        [workspace, other.post],
      ),
    );
    await w.fx.admin((client) =>
      client.query(
        `WITH listed AS (INSERT INTO app.queues (workspace_id, name, tz, created_at)
           VALUES ($1, 'aaa-queue', 'UTC', '2000-01-01') RETURNING id),
         slot AS (INSERT INTO app.queue_slots (workspace_id, queue_id, weekday, local_time)
           SELECT $1, id, 4, '09:00' FROM listed)
         INSERT INTO app.queue_slot_claims (workspace_id, queue_id, slot_at, post_id)
         SELECT $1, id, '2026-03-05T09:00:00Z', $2 FROM listed`,
        [workspace, mine.post],
      ),
    );
    const context = await read(workspace);
    const empty = (context.attention ?? []).filter((item) => item.event === "queue.day_empty");
    expect(empty.map((item) => item.subject.name)).not.toContain("aaa-queue");
  });
});

describe("only the parts asked for are read", () => {
  it("leaves out a part that was not asked for, including the channel rules of the attention list", async () => {
    const { workspace } = await fresh();
    await w.fx.admin((client) =>
      client.query("UPDATE app.channels SET connection_state = 'needs_reconnect' WHERE workspace_id = $1", [
        workspace,
      ]),
    );
    const withChannels = await read(workspace, new Set<ContextPart>(["channels", "attention"]));
    const without = await read(workspace, new Set<ContextPart>(["attention"]));
    expect([withChannels.channels !== undefined, (withChannels.attention ?? []).length]).toEqual([true, 1]);
    expect([without.channels, without.attention]).toEqual([undefined, []]);
  });
});
