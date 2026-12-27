import { randomUUID } from "node:crypto";
import { SealedSecret } from "@shoutory/core/crypto";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { type Fixture, PEPPER, startFixture } from "./auth/harness.js";

// Duplicate is one server route: a new draft from the source's current version, or from the composer's body, with no
// schedule, approval or operation, the labels and an active campaign copied, and the channels nobody can reach dropped.
type User = { id: string; cookie: string };
const manifest = manifestSchema.parse({
  ...fixtureOAuthManifest,
  providerDefault: { max_length: 280, sensitive: false, tag: "x" },
});
let fx: Fixture;
let ws: string;
let other: string;
const users: Record<string, User> = {};
const user = (name: string): User => {
  const found = users[name];
  if (!found) throw new Error(`no user ${name}`);
  return found;
};
let keyNo = 0;
const key = () => `duplicate-key-${++keyNo}`;
const base = (workspace: string) => `/api/v1/workspaces/${workspace}`;
const send = (
  who: User,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) =>
  fx.request(path, {
    method,
    headers: { cookie: who.cookie, ...headers },
    ...(body === undefined ? {} : { body }),
  });
const errorOf = async (answer: Response) =>
  ((await answer.json()) as { error?: { code: string; details?: Record<string, unknown> } }).error;
const dataOf = async (answer: Response) => ((await answer.json()) as { data: Record<string, unknown> }).data;
const variantOf = (channel: string, text = "source text", media: string[] = []) => ({
  channel_id: channel,
  locale: null,
  post_type: media.length > 0 ? "image" : "text",
  text,
  parts: [],
  settings: {},
  media: media.map((id) => ({ media_id: id, alt_text: null, crop: null })),
});
async function makePost(who: User, workspace: string, variants: object[]): Promise<string> {
  const made = await send(who, "POST", `${base(workspace)}/posts`, { draft: { variants } });
  expect(made.status).toBe(201);
  return (await dataOf(made)).id as string;
}
const duplicate = (who: User, post: string, body: unknown = {}, workspace = ws) =>
  send(who, "POST", `${base(workspace)}/posts/${post}/duplicate`, body, { "idempotency-key": key() });
const sql = (text: string, params: unknown[] = []) =>
  fx.admin(async (client) => (await client.query(text, params)).rows) as Promise<Record<string, unknown>[]>;

async function createNamed(kind: "labels" | "campaigns", name: string, colour: string): Promise<string> {
  const made = await send(
    user("editor"),
    "POST",
    `${base(ws)}/${kind}`,
    { name, colour },
    { "idempotency-key": key() },
  );
  return (await dataOf(made)).id as string;
}

// The source as a scheduled, approved post whose target has an operation: none of it may reach a copy.
async function scheduleWithOperation(post: string, channel: string): Promise<void> {
  await sql("UPDATE app.posts SET status = 'approved' WHERE id = $1", [post]);
  const [source] = await sql(
    `UPDATE app.post_variants SET schedule_state = 'scheduled', due_at = now() + interval '1 day', local_due = now(), due_tz = 'UTC'
     WHERE post_id = $1 RETURNING id`,
    [post],
  );
  await fx.admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
         fencing_token, last_actor, idempotency_marker, requested_by, lease_seconds, due_at, next_attempt_at, lateness_deadline)
       VALUES ($1, $2, $3, 'fixture_oauth', 'publish.fixture_oauth', 'publish', 'pending', 'none', 1, 'S', $4, $5, 60,
         now(), now(), now() + interval '2 hours')`,
      [ws, source?.id, channel, randomUUID(), user("editor").id],
    );
    await client.query("COMMIT");
  });
}

async function plantMedia(): Promise<string> {
  const id = randomUUID();
  await fx.admin(async (client) => {
    await client.query(
      `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, width, height, source, created_by, state, sha256)
       VALUES ($1::uuid, $2::uuid, 'ws/' || $2::text || '/' || $1::text || '/1/original', 'dup.png', 'image/png', 400, 300,
         'upload', $3::uuid, 'ready', sha256(convert_to($1::text, 'UTF8')))`,
      [id, ws, user("owner").id],
    );
    await client.query(
      `INSERT INTO app.media_derivatives (workspace_id, media_id, profile, object_key, state, sha256, byte_size)
       VALUES ($1::uuid, $2::uuid, 'stripped', 'ws/' || $1::text || '/' || $2::text || '/1/stripped', 'ready',
         sha256(convert_to($2::text || 'stripped', 'UTF8')), 1000)`,
      [ws, id],
    );
  });
  return id;
}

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
  const founder = await signedUser(fx, "dup-org");
  ws = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
  for (const seatName of ["owner", "editor", "viewer"]) {
    users[seatName] = await signedUser(fx, `dup-${seatName}`);
    await addWorkspaceMember(fx, ws, user(seatName).id, seatName);
  }
  users.foreign = await signedUser(fx, "dup-foreign");
  other = await seedWorkspace(fx, await seedOrganization(fx, user("foreign").id));
  await addWorkspaceMember(fx, other, user("foreign").id, "owner");
});
afterAll(() => fx.close());

describe("who may duplicate which post", () => {
  it("a viewer is refused 403, a foreign source and a soft-deleted one answer not_found, and none makes a post", async () => {
    const channel = await seedChannel(fx, ws, "connected", "dup-c1", "fixture_oauth");
    const post = await makePost(user("editor"), ws, [variantOf(channel)]);
    const theirs = await makePost(user("foreign"), other, [
      variantOf(await seedChannel(fx, other, "connected", "dup-other", "fixture_oauth")),
    ]);
    const gone = await makePost(user("editor"), ws, [variantOf(channel)]);
    await sql("UPDATE app.posts SET deleted_at = now() WHERE id = $1", [gone]);
    const before = (await sql("SELECT count(*)::int AS n FROM app.posts"))[0]?.n;
    const answers = [
      await duplicate(user("viewer"), post),
      await duplicate(user("editor"), theirs),
      await duplicate(user("editor"), gone),
      await duplicate(user("editor"), randomUUID()),
    ];
    expect(answers.map((answer) => answer.status)).toEqual([403, 404, 404, 404]);
    expect((await errorOf(answers[1] as Response))?.code).toBe((await errorOf(answers[3] as Response))?.code);
    expect((await sql("SELECT count(*)::int AS n FROM app.posts"))[0]?.n).toBe(before);
  });

  it("a missing Idempotency-Key is 400 idempotency_key_required", async () => {
    const channel = await seedChannel(fx, ws, "connected", "dup-c2", "fixture_oauth");
    const post = await makePost(user("editor"), ws, [variantOf(channel)]);
    const refused = await send(user("editor"), "POST", `${base(ws)}/posts/${post}/duplicate`, {});
    expect([refused.status, (await errorOf(refused))?.details?.reason]).toEqual([
      400,
      "idempotency_key_required",
    ]);
  });
});

describe("what a duplicate keeps and what it never copies", () => {
  it("copies the variants, media, labels and an active campaign, and nothing of a scheduled source's operation or approval", async () => {
    const channel = await seedChannel(fx, ws, "connected", "dup-c3", "fixture_oauth");
    const media = await plantMedia();
    const post = await makePost(user("editor"), ws, [variantOf(channel, "launch", [media])]);
    const label = await createNamed("labels", "Dup label", "red");
    const campaign = await createNamed("campaigns", "Dup campaign", "teal");
    await send(user("editor"), "PUT", `${base(ws)}/posts/${post}/labels`, { label_ids: [label] });
    await send(user("editor"), "PUT", `${base(ws)}/posts/${post}/campaign`, { campaign_id: campaign });
    await scheduleWithOperation(post, channel);
    const made = await duplicate(user("editor"), post);
    expect(made.status).toBe(201);
    const copy = (await dataOf(made)) as { id: string; version_id: string; dropped: string[] };
    expect([copy.id === post, copy.dropped]).toEqual([false, []]);
    const [row] = await sql("SELECT status, origin, campaign_id FROM app.posts WHERE id = $1", [copy.id]);
    expect([row?.status, row?.origin, row?.campaign_id]).toEqual(["draft", "ui", campaign]);
    const variants = await sql(
      `SELECT v.channel_id, v.text, v.schedule_state, v.due_at, v.frozen_version_id,
         (SELECT count(*)::int FROM app.post_media m WHERE m.variant_id = v.id AND m.media_id = $2) AS media,
         (SELECT count(*)::int FROM app.operations o WHERE o.variant_id = v.id) AS operations
       FROM app.post_variants v WHERE v.post_id = $1`,
      [copy.id, media],
    );
    expect(variants).toEqual([
      {
        channel_id: channel,
        text: "launch",
        schedule_state: "draft",
        due_at: null,
        frozen_version_id: null,
        media: 1,
        operations: 0,
      },
    ]);
    expect(
      (await sql("SELECT label_id FROM app.post_labels WHERE post_id = $1", [copy.id])).map(
        (r) => r.label_id,
      ),
    ).toEqual([label]);
  });
});

describe("what a duplicate leaves out and where it reads from", () => {
  it("an archived campaign is not copied", async () => {
    const channel = await seedChannel(fx, ws, "connected", "dup-c4", "fixture_oauth");
    const post = await makePost(user("editor"), ws, [variantOf(channel)]);
    const campaign = await createNamed("campaigns", "Old", "grey");
    await send(user("editor"), "PUT", `${base(ws)}/posts/${post}/campaign`, { campaign_id: campaign });
    await send(
      user("editor"),
      "POST",
      `${base(ws)}/campaigns/${campaign}/archive`,
      {},
      { "idempotency-key": key() },
    );
    const copy = (await dataOf(await duplicate(user("editor"), post))) as { id: string };
    expect(
      (await sql("SELECT campaign_id FROM app.posts WHERE id = $1", [copy.id]))[0]?.campaign_id,
    ).toBeNull();
  });

  it.each([
    ["the saved version", false],
    ["a sent body that leaves it out", true],
  ])("a file keeps the source's alt text over its default, copied from %s", async (_from, sent) => {
    const channel = await seedChannel(fx, ws, "connected", `dup-alt-${sent}`, "fixture_oauth");
    const media = await plantMedia();
    const own = { media_id: media, alt_text: "The source's words", crop: null };
    const post = await makePost(user("editor"), ws, [
      { ...variantOf(channel, "launch", [media]), media: [own] },
    ]);
    await sql("UPDATE app.media_assets SET alt_text = 'The default' WHERE id = $1", [media]);
    const unsaid = { ...variantOf(channel, "launch", [media]), media: [{ media_id: media, crop: null }] };
    const body = sent ? { draft: { variants: [unsaid] } } : {};
    const copy = (await dataOf(await duplicate(user("editor"), post, body))) as { id: string };
    const stored = await sql(
      `SELECT m.alt_text FROM app.post_media AS m
         JOIN app.post_variants AS v ON v.id = m.variant_id WHERE v.post_id = $1`,
      [copy.id],
    );
    expect(stored).toEqual([{ alt_text: "The source's words" }]);
  });

  it("the composer's body is what is copied when it is sent, and the saved version when it is not", async () => {
    const channel = await seedChannel(fx, ws, "connected", "dup-c5", "fixture_oauth");
    const post = await makePost(user("editor"), ws, [variantOf(channel, "saved text")]);
    const text = async (id: string) =>
      (await sql("SELECT text FROM app.post_variants WHERE post_id = $1", [id]))[0]?.text;
    const plain = (await dataOf(await duplicate(user("editor"), post))) as { id: string };
    const refused = (await dataOf(
      await duplicate(user("editor"), post, { draft: { variants: [variantOf(channel, "refused edit")] } }),
    )) as { id: string };
    expect([await text(plain.id), await text(refused.id)]).toEqual(["saved text", "refused edit"]);
  });
});

describe("the channels a duplicate drops", () => {
  const STATES: [string, boolean][] = [
    ["disabled", true],
    ["disconnected", true],
    ["revoked_by_provider", true],
    ["needs_reconnect", false],
    ["connected", false],
  ];
  it.each(STATES)("a channel in %s is dropped and named: %s", async (state, dropped) => {
    const live = await seedChannel(fx, ws, "connected", `dup-live-${state}`, "fixture_oauth");
    const target = await seedChannel(fx, ws, state, `dup-${state}`, "fixture_oauth");
    const post = await makePost(user("editor"), ws, [variantOf(live), variantOf(target)]);
    const made = await duplicate(user("editor"), post);
    expect(made.status).toBe(201);
    const copy = (await dataOf(made)) as { id: string; dropped: string[] };
    const kept = (
      await sql("SELECT channel_id FROM app.post_variants WHERE post_id = $1 ORDER BY channel_id", [copy.id])
    ).map((r) => r.channel_id);
    expect(copy.dropped).toEqual(dropped ? [target] : []);
    expect(kept).toEqual((dropped ? [live] : [live, target]).sort());
  });
});

// A post as it reads after its send: each channel published, failed or waiting.
async function sentPost(states: string[], tag: string) {
  const channels: string[] = [];
  for (const n of states.keys()) {
    channels.push(await seedChannel(fx, ws, "connected", `dup-${tag}-${n}`, "fixture_oauth"));
  }
  const post = await makePost(
    user("editor"),
    ws,
    channels.map((c) => variantOf(c)),
  );
  await sql("UPDATE app.posts SET status = 'approved' WHERE id = $1", [post]);
  for (const [n, state] of states.entries()) {
    if (state !== "draft") await settle(post, channels[n] as string, state);
  }
  return { post, channels };
}
async function settle(post: string, channel: string, state: string): Promise<void> {
  const [variant] = await sql(
    `UPDATE app.post_variants SET schedule_state = 'settled' WHERE post_id = $1 AND channel_id = $2
     RETURNING id`,
    [post, channel],
  );
  await fx.admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
         fencing_token, last_actor, idempotency_marker, requested_by, lease_seconds, due_at, next_attempt_at,
         lateness_deadline)
       VALUES ($1, $2, $3, 'fixture_oauth', 'publish.fixture_oauth', 'publish', $4, $5, 1, 'S', $6, $7, 60,
         now(), now(), now() + interval '2 hours')`,
      [
        ws,
        variant?.id,
        channel,
        state,
        state === "published" ? "confirmed" : "none",
        randomUUID(),
        user("editor").id,
      ],
    );
    await client.query("COMMIT");
  });
}
const channelsOf = async (post: string) =>
  (await sql("SELECT channel_id FROM app.post_variants WHERE post_id = $1", [post]))
    .map((r) => r.channel_id)
    .sort();

describe("a copy of a post that only some channels got", () => {
  it.each(["failed", "missed", "cancelled", "draft"])(
    "ticks only the channel that is %s, never the one that has the post",
    async (left) => {
      const { post, channels } = await sentPost(["published", left], `part-${left}`);
      const copy = (await dataOf(await duplicate(user("editor"), post))) as { id: string };
      expect(await channelsOf(copy.id)).toEqual([channels[1]]);
    },
  );

  it("sends the same channels from a body that names them all, and says which rule left one out", async () => {
    const { post, channels } = await sentPost(["published", "failed"], "body");
    const body = { draft: { variants: channels.map((c) => variantOf(c, "edited")) } };
    const copy = (await dataOf(await duplicate(user("editor"), post, body))) as {
      id: string;
      dropped: string[];
      not_repeated: string[];
    };
    expect(await channelsOf(copy.id)).toEqual([channels[1]]);
    expect([copy.dropped, copy.not_repeated]).toEqual([[], [channels[0]]]);
  });

  it.each(["scheduled", "needs_approval", "dispatching", "needs_human", "needs_approval after missed"])(
    "leaves out and names a channel that is %s beside a failed one",
    async (told) => {
      const [state = "", earlier] = told.split(" after ");
      const { post, channels } = await sentPost(["draft", "failed"], `other-${told.replaceAll(" ", "-")}`);
      const other = channels[0] as string;
      if (earlier) await settle(post, other, earlier);
      if (state === "scheduled" || state === "needs_approval") {
        await sql("UPDATE app.post_variants SET schedule_state = $3 WHERE post_id = $1 AND channel_id = $2", [
          post,
          other,
          state,
        ]);
      } else await settle(post, other, state);
      const copy = (await dataOf(await duplicate(user("editor"), post))) as {
        id: string;
        not_repeated: string[];
      };
      expect([await channelsOf(copy.id), copy.not_repeated]).toEqual([[channels[1]], [other]]);
    },
  );

  it("says the channels left are disconnected, not that none can be reached at all", async () => {
    const { post, channels } = await sentPost(["published", "failed"], "gone");
    await sql("UPDATE app.channels SET connection_state = 'disconnected' WHERE id = $1", [channels[1]]);
    const refused = await duplicate(user("editor"), post);
    expect([refused.status, (await errorOf(refused))?.details]).toEqual([
      422,
      { reason: "unsent_unreachable" },
    ]);
  });

  it("copies every channel of a post that all of them got", async () => {
    const { post, channels } = await sentPost(["published", "published"], "whole");
    const copy = (await dataOf(await duplicate(user("editor"), post))) as { id: string };
    expect(await channelsOf(copy.id)).toEqual([...channels].sort());
  });
});

describe("the channels a duplicate cannot reach", () => {
  it("a channel of another workspace in the body is dropped and named, and never read", async () => {
    const live = await seedChannel(fx, ws, "connected", "dup-own", "fixture_oauth");
    const post = await makePost(user("editor"), ws, [variantOf(live)]);
    const foreign = await seedChannel(fx, other, "connected", "dup-foreign", "fixture_oauth");
    const made = await send(
      user("editor"),
      "POST",
      `${base(ws)}/posts/${post}/duplicate`,
      {
        draft: { variants: [variantOf(live), variantOf(foreign)] },
      },
      { "idempotency-key": `dup-foreign-${foreign}` },
    );
    expect(made.status).toBe(201);
    expect(((await dataOf(made)) as { dropped: string[] }).dropped).toEqual([foreign]);
  });

  it("a channel deleted since is dropped and named", async () => {
    const live = await seedChannel(fx, ws, "connected", "dup-live-gone", "fixture_oauth");
    const post = await makePost(user("editor"), ws, [variantOf(live)]);
    const gone = randomUUID();
    const made = await send(
      user("editor"),
      "POST",
      `${base(ws)}/posts/${post}/duplicate`,
      {
        draft: { variants: [variantOf(live), variantOf(gone)] },
      },
      { "idempotency-key": `dup-gone-${gone}` },
    );
    expect(made.status).toBe(201);
    expect(((await dataOf(made)) as { dropped: string[] }).dropped).toEqual([gone]);
  });

  it("none left is 422 no_channel_left and no draft is made", async () => {
    const dead = await seedChannel(fx, ws, "disabled", "dup-dead", "fixture_oauth");
    const post = await makePost(user("editor"), ws, [variantOf(dead)]);
    const before = (await sql("SELECT count(*)::int AS n FROM app.posts"))[0]?.n;
    const refused = await duplicate(user("editor"), post);
    const error = await errorOf(refused);
    expect([refused.status, error?.code, error?.details?.reason]).toEqual([
      422,
      "unprocessable_content",
      "no_channel_left",
    ]);
    expect((await sql("SELECT count(*)::int AS n FROM app.posts"))[0]?.n).toBe(before);
  });
});

describe("a duplicate runs in one transaction", () => {
  it("a failing setter leaves no draft", async () => {
    const channel = await seedChannel(fx, ws, "connected", "dup-tx", "fixture_oauth");
    const post = await makePost(user("editor"), ws, [variantOf(channel)]);
    const label = await createNamed("labels", "Tx label", "red");
    await send(user("editor"), "PUT", `${base(ws)}/posts/${post}/labels`, { label_ids: [label] });
    await sql(
      `CREATE FUNCTION app.dup_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
         IF NEW.post_id <> '${post}'::uuid THEN RAISE EXCEPTION 'the setter failed'; END IF; RETURN NEW; END $$`,
    );
    await sql(
      "CREATE TRIGGER dup_fail BEFORE INSERT ON app.post_labels FOR EACH ROW EXECUTE FUNCTION app.dup_fail()",
    );
    try {
      const before = (await sql("SELECT count(*)::int AS n FROM app.posts"))[0]?.n;
      const failed = await duplicate(user("editor"), post);
      expect(failed.status).toBeGreaterThanOrEqual(500);
      expect((await sql("SELECT count(*)::int AS n FROM app.posts"))[0]?.n).toBe(before);
    } finally {
      await sql("DROP TRIGGER dup_fail ON app.post_labels");
      await sql("DROP FUNCTION app.dup_fail()");
      await sql("DELETE FROM app.post_labels");
      await sql("DELETE FROM app.labels");
    }
  });
});

describe("a duplicate that loses a race to a label delete", () => {
  it("a label deleted while the copy sets it is 409 version_changed, and no draft is left", async () => {
    const channel = await seedChannel(fx, ws, "connected", "dup-label-race", "fixture_oauth");
    const post = await makePost(user("editor"), ws, [variantOf(channel)]);
    const label = await createNamed("labels", "Race label", "red");
    await send(user("editor"), "PUT", `${base(ws)}/posts/${post}/labels`, { label_ids: [label] });
    const before = (await sql("SELECT count(*)::int AS n FROM app.posts"))[0]?.n;
    const refused = await fx.admin(async (client) => {
      await client.query("BEGIN");
      await client.query("DELETE FROM app.labels WHERE id = $1", [label]);
      const pending = duplicate(user("editor"), post);
      for (let tries = 0; tries < 100; tries++) {
        const waiting = await client.query("SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted");
        if (waiting.rows[0].n > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await client.query("COMMIT");
      return pending;
    });
    const error = await errorOf(refused);
    expect([refused.status, error?.code, error?.details?.reason]).toEqual([
      409,
      "conflict",
      "version_changed",
    ]);
    expect((await sql("SELECT count(*)::int AS n FROM app.posts"))[0]?.n).toBe(before);
  });
});

describe("a duplicate that loses a race answers as the create route does", () => {
  it("a channel removed while the copy is made is 409 reference_removed, not a server error", async () => {
    const channel = await seedChannel(fx, ws, "connected", "dup-removed", "fixture_oauth");
    const post = await makePost(user("editor"), ws, [variantOf(channel)]);
    await sql(
      `CREATE FUNCTION app.dup_removed() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
         RAISE foreign_key_violation USING TABLE = 'post_variants', MESSAGE = 'the channel is gone'; END $$`,
    );
    await sql(
      "CREATE TRIGGER dup_removed BEFORE INSERT ON app.post_variants FOR EACH ROW EXECUTE FUNCTION app.dup_removed()",
    );
    try {
      const refused = await duplicate(user("editor"), post);
      const error = await errorOf(refused);
      expect([refused.status, error?.code, error?.details?.reason]).toEqual([
        409,
        "conflict",
        "reference_removed",
      ]);
    } finally {
      await sql("DROP TRIGGER dup_removed ON app.post_variants");
      await sql("DROP FUNCTION app.dup_removed()");
    }
  });
});
