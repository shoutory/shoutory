import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  bearer,
  dataOf,
  errorOf,
  idem,
  type Minted,
  mintKey,
  type Planted,
  plantOperation,
  plantPost,
  postsPath,
  send,
  startWorld,
  type World,
} from "../../support/public-posts-world.js";

// What a key gets from the resume route: it continues a partially published target from its first unpublished part,
// refuses with one reason, and never accepts content.
let w: World;
let key: Minted;
beforeAll(async () => {
  w = await startWorld();
  key = await mintKey(w, ["posts:read", "posts:schedule"]);
}, 120_000);
afterAll(() => w.fx.close());

// A published root, then a second part that failed before it reached the provider.
async function partial(): Promise<Planted> {
  const p = await plantPost(w, "published");
  const part = await plantOperation(w, p, w.channel, "failed");
  await w.fx.admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query("UPDATE app.operations SET part_index = 1, effect = 'none' WHERE id = $1", [part]);
    await client.query("UPDATE app.posts SET status = 'partially_published' WHERE id = $1", [p.post]);
    await client.query(
      'UPDATE app.post_versions SET snapshot = jsonb_set(snapshot, \'{draft,variants,0,parts}\', \'[{"kind":"thread_reply","text":"one"}]\') WHERE id = $1',
      [p.version],
    );
    await client.query("COMMIT");
  });
  return p;
}
const resume = (p: Planted, body: unknown = { channel_id: w.channel }, headers = idem()) =>
  send(w, "POST", postsPath(p.workspace, `/${p.post}/resume`), {
    headers: { ...bearer(key.key), ...headers },
    body,
  });
const publishOps = (p: Planted) =>
  w.fx.admin(
    async (client) =>
      (
        await client.query(
          "SELECT part_index, state FROM app.operations WHERE variant_id = $1 AND kind = 'publish' ORDER BY part_index, created_at",
          [p.variant],
        )
      ).rows,
  );

describe("POST resume with content nested thousands deep", () => {
  // Written by hand: the helper's own JSON encoder cannot go that deep either.
  const deep = `${"[".repeat(20_000)}${"]".repeat(20_000)}`;

  it("refuses it as invalid input, never as a fault of the server", async () => {
    const p = await partial();
    const answer = await w.fx.app.request(
      `https://app.example.test${postsPath(p.workspace, `/${p.post}/resume`)}`,
      {
        method: "POST",
        headers: {
          host: "app.example.test",
          "content-type": "application/json",
          ...bearer(key.key),
          ...idem(),
        },
        body: `{"channel_id":"${w.channel}","text":${deep}}`,
      },
      { incoming: { socket: { remoteAddress: "198.51.100.249" } } },
    );
    expect([answer.status < 500, answer.status >= 400, await publishOps(p)]).toEqual([
      true,
      true,
      expect.objectContaining({ length: 2 }),
    ]);
  });
});

describe("POST resume", () => {
  it("answers 202 with the variant and the part it continues from, and queues one operation", async () => {
    const p = await partial();
    const answer = await resume(p);
    expect(answer.status).toBe(202);
    const data = await dataOf(answer);
    expect(data.variants).toEqual([{ variant_id: p.variant, locale: null, next_part_index: 1 }]);
    expect((await publishOps(p)).map((op) => [op.part_index, op.state])).toEqual([
      [0, "published"],
      [1, "failed"],
      [1, "pending"],
    ]);
  });

  it("answers a repeat with the same key as the first answer and queues nothing more", async () => {
    const p = await partial();
    const headers = idem();
    const first = await resume(p, { channel_id: w.channel }, headers);
    const again = await resume(p, { channel_id: w.channel }, headers);
    expect([again.status, await dataOf(again)]).toEqual([first.status, await dataOf(first)]);
    expect(await publishOps(p)).toHaveLength(3);
  });

  it("answers a second resume with another key 409 operation_in_flight", async () => {
    const p = await partial();
    await resume(p);
    const second = await resume(p);
    expect([second.status, (await errorOf(second))?.details]).toEqual([
      409,
      { reason: "operation_in_flight" },
    ]);
  });

  it("resumes the variant it names, and answers 404 for one of another post", async () => {
    const [p, other] = [await partial(), await partial()];
    const foreign = await resume(p, { channel_id: w.channel, variant_id: other.variant });
    expect(foreign.status).toBe(404);
    const answer = await resume(p, { channel_id: w.channel, variant_id: p.variant });
    expect(answer.status).toBe(202);
    expect((await dataOf(answer)).variants).toEqual([
      { variant_id: p.variant, locale: null, next_part_index: 1 },
    ]);
    expect(await publishOps(other)).toHaveLength(2);
  });

  it("answers 409 not_partial for a target whose parts are all published", async () => {
    const p = await plantPost(w, "published");
    const answer = await resume(p);
    expect([answer.status, (await errorOf(answer))?.details]).toEqual([409, { reason: "not_partial" }]);
  });
});

describe("what a resume refuses to take", () => {
  it.each(["text", "parts", "media", "settings", "schedule", "local_due"])(
    "answers 422 resume_cannot_edit for a body that carries %s and changes nothing",
    async (field) => {
      const p = await partial();
      const answer = await resume(p, { channel_id: w.channel, [field]: field === "parts" ? [] : "x" });
      expect([answer.status, (await errorOf(answer))?.code, (await errorOf(answer))?.details]).toEqual([
        422,
        "unprocessable_content",
        { reason: "resume_cannot_edit" },
      ]);
      expect(await publishOps(p)).toHaveLength(2);
    },
  );

  it("answers 404 for a post of another workspace and queues nothing", async () => {
    const foreign = await plantPost(w, "published", { workspace: w.other });
    const answer = await resume({ ...foreign, workspace: w.ws, post: foreign.post });
    expect(answer.status).toBe(404);
    expect(await publishOps(foreign)).toHaveLength(1);
  });

  it("keeps the origin of the post and takes no budget", async () => {
    const p = await partial();
    const before = await w.fx.admin((c) =>
      c.query("SELECT origin, origin_principal FROM app.posts WHERE id = $1", [p.post]),
    );
    await resume(p);
    const after = await w.fx.admin((c) =>
      c.query("SELECT origin, origin_principal FROM app.posts WHERE id = $1", [p.post]),
    );
    const reserved = await w.fx.admin((c) =>
      c.query("SELECT 1 FROM app.usage_reservations WHERE workspace_id = $1", [p.workspace]),
    );
    expect([after.rows, reserved.rowCount]).toEqual([before.rows, 0]);
  });

  it("answers 404 for an id that never existed", async () => {
    const answer = await resume({ ...(await partial()), post: randomUUID() });
    expect(answer.status).toBe(404);
  });
});
