import { randomUUID } from "node:crypto";
import { SealedSecret } from "@shoutory/core/crypto";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leaks } from "../support/canary.js";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { type Fixture, PEPPER, startFixture } from "./auth/harness.js";

type User = { id: string; cookie: string };
const SEATS = ["owner", "editor", "viewer"] as const;
const manifest = manifestSchema.parse(fixtureOAuthManifest);
const CANARY = "canary-provider-words-1";
let fx: Fixture;
let ws: string;
let other: string;
let c1: string;
let c2: string;
let cOther: string;
const users: Record<string, User> = {};
const user = (name: string): User => {
  const found = users[name];
  if (!found) throw new Error(`no user ${name}`);
  return found;
};

beforeAll(async () => {
  fx = await startFixture({
    channels: {
      providers: {
        fixture_oauth: {
          adapter: createFixtureAdapter({ baseUrl: "http://127.0.0.1:1", clientId: "c" }),
          manifest,
        },
      },
      fetch,
      pepper: new SealedSecret(PEPPER),
    },
  });
  const founder = await signedUser(fx, "plist-org");
  ws = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
  for (const name of [...SEATS, "foreign"]) users[name] = await signedUser(fx, `plist-${name}`);
  for (const seat of SEATS) await addWorkspaceMember(fx, ws, user(seat).id, seat);
  other = await seedWorkspace(fx, await seedOrganization(fx, user("foreign").id));
  await addWorkspaceMember(fx, other, user("foreign").id, "owner");
  c1 = await seedChannel(fx, ws, "connected", "plist-c1", "fixture_oauth");
  c2 = await seedChannel(fx, ws, "connected", "plist-c2", "fixture_oauth");
  cOther = await seedChannel(fx, other, "connected", "plist-other", "fixture_oauth");
});
afterAll(async () => {
  await fx.close();
});

interface TargetSpec {
  channel?: string;
  state?: string;
  published?: boolean;
  held?: boolean;
  operation?: string;
  /** The channel is frozen to the earlier of the two versions, not the current one. */
  frozenEarlier?: boolean;
  /** What the operation carried, where it is not the current version either. */
  sentEarlier?: boolean;
  /** The channel's own text where a case reads it: a save writes it with the current version. */
  tableText?: string;
}
interface Spec {
  workspace?: string;
  text?: string | null;
  status?: string;
  updated?: Date;
  deleted?: boolean;
  targets?: TargetSpec[];
}
interface Planted {
  post: string;
  version: string;
}

// The rows are written as stored facts, past the triggers that keep them in step, so each case names its own shape.
async function plant(spec: Spec = {}): Promise<Planted> {
  const workspace = spec.workspace ?? ws;
  const targets = spec.targets ?? [{ channel: workspace === ws ? c1 : cOther }];
  const text = spec.text === undefined ? "a post" : spec.text;
  const heldMedia = randomUUID();
  const snapshot = (words: string | null, media: object = {}) => ({
    version: 1,
    draft: { variants: words === null ? [] : [{ channel_id: targets[0]?.channel, text: words }] },
    resolved: { variants: [], media, manifestDigest: {} },
  });
  return fx.admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    const post = (
      await client.query(
        `INSERT INTO app.posts (workspace_id, author_kind, author_id, status, updated_at, deleted_at)
         VALUES ($1, 'user', $2, $3, $4, $5) RETURNING id`,
        [
          workspace,
          user("owner").id,
          spec.status ?? "draft",
          spec.updated ?? new Date(),
          spec.deleted ? new Date() : null,
        ],
      )
    ).rows[0].id as string;
    const insertVersion = async (no: number, content: object) =>
      (
        await client.query(
          `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
           VALUES ($1, $2, $3, 'save', $4::jsonb, decode(repeat('ab', 32), 'hex'), $5) RETURNING id`,
          [workspace, post, no, JSON.stringify(content), user("owner").id],
        )
      ).rows[0].id as string;
    const earlier = await insertVersion(1, snapshot("an earlier text"));
    const version = await insertVersion(
      2,
      snapshot(text, targets.some((t) => t.held) ? { [heldMedia]: "ab" } : {}),
    );
    await client.query("UPDATE app.posts SET current_version_id = $2 WHERE id = $1", [post, version]);
    for (const target of targets) await plantTarget(client, { workspace, post, version, earlier }, target);
    await client.query("COMMIT");
    return { post, version };
  });
}

type Admin = Parameters<Parameters<Fixture["admin"]>[0]>[0];
async function plantTarget(
  client: Admin,
  at: { workspace: string; post: string; version: string; earlier: string },
  target: TargetSpec,
): Promise<void> {
  const channel = target.channel ?? c1;
  const frozen = target.frozenEarlier ? at.earlier : at.version;
  const carried = target.sentEarlier ? at.earlier : at.version;
  const variant = (
    await client.query(
      `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, text, schedule_state, local_due, due_tz,
         due_at, frozen_version_id, published_at)
       VALUES ($1, $2, $3, $7, $4, '2099-01-05 09:00', 'UTC', '2099-01-05T09:00:00Z',
         CASE WHEN $4 = 'draft' THEN NULL ELSE $5::uuid END, CASE WHEN $6::boolean THEN now() END) RETURNING id`,
      [
        at.workspace,
        at.post,
        channel,
        target.state ?? "draft",
        frozen,
        target.published ?? false,
        target.tableText ?? "the variant table text",
      ],
    )
  ).rows[0].id as string;
  if (target.operation === undefined) return;
  const op = (
    await client.query(
      `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
         last_actor, due_at, lateness_deadline, idempotency_marker, frozen_version_id,
         frozen_snapshot_hash, requested_by, lease_seconds, fencing_token)
       VALUES ($1, $2, $3, 'fixture_oauth', 'publish.fixture_oauth', 'publish', $4, 'possible', 'S', now(),
         now() + interval '2 hours', $5, $6, decode(repeat('ab', 32), 'hex'), $7, 60, 1) RETURNING id`,
      [at.workspace, variant, channel, target.operation, `m-${randomUUID()}`, carried, user("owner").id],
    )
  ).rows[0].id as string;
  await client.query(
    `INSERT INTO app.operation_attempts (workspace_id, operation_id, attempt_no, step, fencing_token, effect,
       http_status, error_class, provider_code, response_excerpt)
     VALUES ($1, $2, 1, 'commit', 1, 'possible', 502, 'server', $3, $3)`,
    [at.workspace, op, CANARY],
  );
}

const list = (who: User, query = "", workspace = ws) =>
  fx.request(`/api/v1/workspaces/${workspace}/posts${query}`, { headers: { cookie: who.cookie } });
type Row = Record<string, unknown> & { id: string; targets: Record<string, unknown>[] };
const pageOf = async (answer: Response) =>
  (await answer.json()) as { data: Row[]; meta: { next_cursor: string | null } };
const idsOf = async (answer: Response) => (await pageOf(answer)).data.map((row) => row.id);

describe("the posts list", () => {
  it("pages newest first by update time then id, resumes from a cursor and ends with no cursor", async () => {
    const marker = new Date("2031-01-01T00:00:00Z");
    const at = (minutes: number) => new Date(marker.getTime() + minutes * 60_000);
    const oldest = await plant({ updated: at(0) });
    const tieA = await plant({ updated: at(5) });
    const tieB = await plant({ updated: at(5) });
    const newest = await plant({ updated: at(9) });
    const [tieLow, tieHigh] = [tieA.post, tieB.post].sort();
    const first = await pageOf(await list(user("viewer"), "?limit=2"));
    expect(first.data.map((row) => row.id)).toEqual([newest.post, tieHigh]);
    const second = await pageOf(await list(user("viewer"), `?limit=2&cursor=${first.meta.next_cursor}`));
    expect(second.data.map((row) => row.id)).toEqual([tieLow, oldest.post]);
  });

  it("ends the last page with no cursor", async () => {
    const page = await pageOf(await list(user("viewer"), "?limit=100"));
    expect(page.meta.next_cursor).toBeNull();
  });

  it("refuses a cursor that is not a signed one, a bare id of another workspace's post included", async () => {
    const foreign = await plant({ workspace: other });
    for (const cursor of [randomUUID(), foreign.post]) {
      expect((await list(user("viewer"), `?cursor=${cursor}`)).status).toBe(400);
    }
  });

  it("never shows another workspace's post, and a member of that workspace gets 404 on this path", async () => {
    const mine = await plant();
    const foreign = await plant({ workspace: other });
    const ids = await idsOf(await list(user("viewer"), "?limit=100"));
    expect(ids).toContain(mine.post);
    expect(ids).not.toContain(foreign.post);
    expect(await idsOf(await list(user("foreign"), "?limit=100", other))).toContain(foreign.post);
    expect((await list(user("foreign"))).status).toBe(404);
  });

  it("excludes deleted posts", async () => {
    const gone = await plant({ deleted: true });
    expect(await idsOf(await list(user("viewer"), "?limit=100"))).not.toContain(gone.post);
  });

  it.each(["owner", "editor", "viewer"])("a %s reads the list", async (seat) => {
    expect((await list(user(seat))).status).toBe(200);
  });
});

describe("the order of the posts list under a rollup that changes nothing", () => {
  it("keeps its order and its pages when a resolution moves an operation and the post's own fields stay the same", async () => {
    const marker = new Date("2020-01-01T00:00:00Z");
    const at = (minutes: number) => new Date(marker.getTime() + minutes * 60_000);
    const older = await plant({
      status: "needs_attention",
      updated: at(0),
      targets: [{ state: "held", operation: "needs_human" }],
    });
    const newer = await plant({ updated: at(10) });
    const { variant, operation } = await fx.admin(async (client) => {
      const found = (
        await client.query(
          `SELECT v.id AS variant, o.id AS operation FROM app.post_variants v
           JOIN app.operations o ON o.variant_id = v.id WHERE v.post_id = $1`,
          [older.post],
        )
      ).rows[0];
      await client.query("SELECT app.ledger_rollup($1::uuid, $2::uuid, NULL)", [ws, found.variant]);
      await client.query("UPDATE app.posts SET updated_at = $2 WHERE id = $1", [older.post, at(0)]);
      await client.query("UPDATE app.post_variants SET updated_at = $2 WHERE post_id = $1", [
        older.post,
        at(0),
      ]);
      return found as { variant: string; operation: string };
    });
    expect(variant).toBeDefined();
    // One row a page, so the cursor that follows the post is the one its page answers.
    const pageAfter = async (post: string) => {
      let page = await pageOf(await list(user("viewer"), "?limit=1"));
      while (page.data[0]?.id !== post && page.meta.next_cursor !== null) {
        page = await pageOf(await list(user("viewer"), `?limit=1&cursor=${page.meta.next_cursor}`));
      }
      return pageOf(await list(user("viewer"), `?limit=1&cursor=${page.meta.next_cursor}`));
    };
    const shown = async () => {
      const full = (await pageOf(await list(user("viewer"), "?limit=100"))).data;
      const cursorPage = await pageAfter(newer.post);
      const ids = full.map((row) => row.id).filter((id) => [older.post, newer.post].includes(id));
      return {
        ids,
        stamp: full.find((row) => row.id === older.post)?.updated_at,
        first: cursorPage.data.map((row) => row.id),
      };
    };
    const before = await shown();
    expect(before.ids).toEqual([newer.post, older.post]);
    const resolved = await fx.request(`/api/v1/workspaces/${ws}/operations/${operation}/resolutions`, {
      method: "POST",
      headers: { cookie: user("owner").cookie },
      body: { kind: "dismiss" },
    });
    expect(resolved.status).toBe(200);
    expect(await shown()).toEqual(before);
  });
});

describe("what a posts list row shows", () => {
  it("filters by one status and refuses a status that does not exist", async () => {
    const failed = await plant({ status: "failed" });
    const draft = await plant({ status: "draft" });
    const ids = await idsOf(await list(user("viewer"), "?status=failed&limit=100"));
    expect(ids).toContain(failed.post);
    expect(ids).not.toContain(draft.post);
    const refused = await list(user("viewer"), "?status=bogus");
    expect(refused.status).toBe(400);
  });

  it.each([
    ["a short text", "hello", "hello"],
    ["a text of 200 astral characters", "😀".repeat(200), "😀".repeat(140)],
    ["a draft with no variant", null, null],
  ])("the excerpt of %s is taken from the current version", async (_name, text, excerpt) => {
    const planted = await plant({ text });
    const row = (await pageOf(await list(user("viewer"), "?limit=100"))).data.find(
      (r) => r.id === planted.post,
    );
    expect(row?.excerpt).toBe(excerpt);
    expect(row?.current_version_id).toBe(planted.version);
  });
});

describe("the targets of a posts list row", () => {
  it("answers each post with its targets, the held reason and the counts, and nothing else", async () => {
    const planted = await plant({
      status: "partially_published",
      targets: [
        { channel: c1, state: "settled", published: true, operation: "published" },
        { channel: c2, state: "scheduled", held: true },
      ],
    });
    const row = (await pageOf(await list(user("viewer"), "?status=partially_published&limit=100"))).data.find(
      (r) => r.id === planted.post,
    );
    expect(Object.keys(row ?? {}).sort()).toEqual(
      "approval_notice author_id author_kind author_name confirmed_by_person current_version_id excerpt excerpt_channel_id id labels published_count state status target_count targets updated_at".split(
        " ",
      ),
    );
    expect(row).toMatchObject({ published_count: 1, target_count: 2, author_kind: "user" });
    const byChannel = new Map(row?.targets.map((t) => [t.channel_id, t]));
    expect(byChannel.get(c1)).toMatchObject({
      schedule_state: "settled",
      presence: "present",
      due_tz: "UTC",
      hold_reason: null,
      operation_state: "published",
    });
    expect(byChannel.get(c2)).toMatchObject({
      schedule_state: "scheduled",
      hold_reason: "held_media",
      operation_state: null,
    });
    for (const target of row?.targets ?? []) {
      expect(Object.keys(target).sort()).toEqual([
        "channel_id",
        "channel_name",
        "due_at",
        "due_disambiguation",
        "due_tz",
        "hold_reason",
        "local_due",
        "locale",
        "operation_kind",
        "operation_state",
        "presence",
        "published_at",
        "schedule_state",
        "unscheduled_change",
        "variant_id",
      ]);
    }
  });
});

describe("the text a channel sends once the post has changed", () => {
  const old = "an earlier text";
  const fresh = "a post";
  const done = { published: true, state: "settled", operation: "published", frozenEarlier: true };
  it.each<[string, TargetSpec, string, boolean, string | null]>([
    ["scheduled, then edited", { state: "scheduled", frozenEarlier: true }, old, true, old],
    ["on hold, then edited", { state: "held", frozenEarlier: true }, old, true, old],
    ["approved, then edited", { state: "approved", frozenEarlier: true }, old, true, old],
    ["waiting for approval, then edited", { state: "needs_approval", frozenEarlier: true }, old, true, old],
    ["published, the draft then changed", { ...done, sentEarlier: true }, old, false, old],
    ["published, then edited by a confirmed edit", done, fresh, false, null],
    ["a draft", { state: "draft" }, fresh, false, null],
    ["scheduled and unchanged", { state: "scheduled" }, fresh, false, null],
  ])("%s", async (_title, target, excerpt, unscheduled, sent) => {
    const { post } = await plant({ text: fresh, targets: [{ channel: c1, tableText: fresh, ...target }] });
    const listed = (await pageOf(await list(user("viewer"), "?limit=100"))).data.find((r) => r.id === post);
    expect([listed?.excerpt, listed?.targets[0]?.unscheduled_change]).toEqual([excerpt, unscheduled]);

    const read = async (path: string) =>
      (
        (await (await fx.request(path, { headers: { cookie: user("viewer").cookie } })).json()) as {
          data: Row;
        }
      ).data;
    const detail = await read(`/api/v1/workspaces/${ws}/posts/${post}`);
    expect([detail.targets[0]?.unscheduled_change, detail.targets[0]?.sent]).toEqual([
      unscheduled,
      sent === null ? null : { text: sent, settings: {} },
    ]);
    const calendar = (await read(
      `/api/v1/workspaces/${ws}/calendar?from=2099-01-01T00:00:00Z&to=2099-02-01T00:00:00Z`,
    )) as unknown as { items: { post_id: string; excerpt: string; unscheduled_change: boolean }[] };
    const item = calendar.items.find((one) => one.post_id === post);
    expect([item?.excerpt, item?.unscheduled_change]).toEqual([excerpt, unscheduled]);
  });
});

describe("the other readers of a post's text, after a scheduled post is edited", () => {
  const path = (rest: string) => `/api/v1/workspaces/${ws}${rest}`;
  const read = async <T>(rest: string) =>
    (
      (await (await fx.request(path(rest), { headers: { cookie: user("owner").cookie } })).json()) as {
        data: T;
      }
    ).data;
  const scheduled: TargetSpec = { state: "scheduled", frozenEarlier: true };
  const sent: TargetSpec = {
    state: "settled",
    published: true,
    operation: "published",
    frozenEarlier: true,
    sentEarlier: true,
  };

  const queued = async (post: string) => {
    const queue = await fx.admin(async (client) => {
      const made = await client.query(
        "INSERT INTO app.queues (workspace_id, name, tz) VALUES ($1, $2, 'UTC') RETURNING id",
        [ws, `plist-queue-${randomUUID()}`],
      );
      await client.query(
        `INSERT INTO app.queue_slot_claims (workspace_id, queue_id, slot_at, post_id)
         VALUES ($1, $2, '2099-01-05T09:00:00Z', $3)`,
        [ws, made.rows[0].id, post],
      );
      return made.rows[0].id as string;
    });
    const answer = await read<{ posts: { post_id: string; excerpt: string }[] }>(`/queues/${queue}/posts`);
    return answer.posts.find((one) => one.post_id === post)?.excerpt;
  };
  const restoreReview = async (post: string) =>
    (await read<{ post_id: string; excerpt: string }[]>("/restore-hold?limit=100")).find(
      (one) => one.post_id === post,
    )?.excerpt;
  const disconnectList = async (post: string, channel: string) =>
    (
      await read<{ scheduled: { postId: string; excerpt?: string }[] }>(
        `/channels/${channel}/disconnect-impact`,
      )
    ).scheduled.find((one) => one.postId === post)?.excerpt;
  const channelActivity = async (_post: string, channel: string) =>
    (await read<{ operations: { excerpt?: string }[] }>(`/channels/${channel}/detail`)).operations[0]
      ?.excerpt;

  it.each([
    ["the queue's list", scheduled, queued],
    ["the restore review", scheduled, restoreReview],
    ["the disconnect list", scheduled, disconnectList],
    ["the channel's activity", sent, channelActivity],
  ] as const)("%s shows the text that goes out", async (_reader, target, excerptOf) => {
    const channel = await seedChannel(fx, ws, "connected", `plist-${randomUUID()}`, "fixture_oauth");
    const { post } = await plant({ text: "a post", targets: [{ channel, ...target }] });
    expect(await excerptOf(post, channel)).toBe("an earlier text");
  });
});

describe("the channel name each target carries", () => {
  it.each(["connected", "disconnected"])(
    "is answered to whoever reads the post, for a channel that is %s",
    async (state) => {
      const name = `plist-named-${state}`;
      const channel = await seedChannel(fx, ws, state, name, "fixture_oauth");
      const { post } = await plant({ targets: [{ channel, state: "scheduled" }] });
      const read = async (rest: string) =>
        (await (
          await fx.request(`/api/v1/workspaces/${ws}${rest}`, { headers: { cookie: user("viewer").cookie } })
        ).json()) as { data: unknown };
      const listed = ((await read("/posts?limit=100")).data as Row[]).find((row) => row.id === post);
      const detail = (await read(`/posts/${post}`)).data as Row;
      const calendar = (await read("/calendar?from=2099-01-01T00:00:00Z&to=2099-02-01T00:00:00Z")).data as {
        items: { post_id: string; channel_name?: string }[];
      };
      expect([
        listed?.targets[0]?.channel_name,
        detail.targets[0]?.channel_name,
        calendar.items.find((item) => item.post_id === post)?.channel_name,
      ]).toEqual([name, name, name]);
    },
  );
});

describe("the author's name a signed-in person reads", () => {
  it.each([
    ["a member", "owner", true],
    ["one who is not a member any more", "foreign", false],
  ])("is given for %s only while they work here", async (_who, author, named) => {
    const { post } = await plant({});
    const stored = await fx.admin(async (client) => {
      await client.query("UPDATE app.posts SET author_id = $2 WHERE id = $1", [post, user(author).id]);
      return client.query('SELECT name FROM auth."user" WHERE id = $1', [user(author).id]);
    });
    const listed = (await pageOf(await list(user("viewer"), "?limit=100"))).data.find(
      (row) => row.id === post,
    );
    expect(listed?.author_name).toBe(named ? stored.rows[0].name : null);
  });
});

describe("what a posts list never carries", () => {
  it("carries no provider word, code or error body, in any encoding", async () => {
    await plant({ targets: [{ channel: c1, state: "scheduled", operation: "failed" }] });
    const text = await (await list(user("viewer"), "?limit=100")).text();
    expect(text).toContain('"operation_state":"failed"');
    expect(leaks(text, [CANARY, "the variant table text"])).toEqual([]);
    for (const field of ["provider", "response", "reason_code", "error"]) expect(text).not.toContain(field);
  });
});

describe("one version of a post", () => {
  const version = (who: User, post: string, id: string, workspace = ws) =>
    fx.request(`/api/v1/workspaces/${workspace}/posts/${post}/versions/${id}`, {
      headers: { cookie: who.cookie },
    });

  it.each(["owner", "viewer"])("a %s gets the version with its draft and nothing else", async (seat) => {
    const planted = await plant({ text: "the draft text" });
    const answer = await version(user(seat), planted.post, planted.version);
    expect(answer.status).toBe(200);
    const { data } = (await answer.json()) as { data: Record<string, unknown> };
    expect(Object.keys(data).sort()).toEqual([
      "created_at",
      "created_by",
      "draft",
      "id",
      "kind",
      "version_no",
    ]);
    expect(data).toMatchObject({
      id: planted.version,
      version_no: 2,
      kind: "save",
      created_by: user("owner").id,
      draft: { variants: [{ channel_id: c1, text: "the draft text" }] },
    });
  });

  it("answers 404 for an unknown version, another post's version, and another workspace's post or version", async () => {
    const mine = await plant();
    const second = await plant();
    const foreign = await plant({ workspace: other });
    const missing = await version(user("viewer"), mine.post, randomUUID());
    const wrongPost = await version(user("viewer"), mine.post, second.version);
    const foreignPost = await version(user("viewer"), foreign.post, foreign.version);
    const foreignPath = await version(user("foreign"), foreign.post, foreign.version);
    for (const answer of [missing, wrongPost, foreignPost, foreignPath]) {
      expect(answer.status).toBe(404);
      expect(((await answer.json()) as { error: { code: string } }).error.code).toBe("not_found");
    }
  });
});
