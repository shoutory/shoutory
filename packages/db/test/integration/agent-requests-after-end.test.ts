import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import { plantAgent } from "../support/agent-seed.js";
import { approvalDb, FACTS, IP, requestId, SCHEDULE } from "../support/approval-db.js";
import { freshWorkspace, plantChannel, plantPost, seat } from "../support/approval-seed.js";
import { keySeat } from "../support/key-seed.js";
import { asUser, U } from "../support/members-seed.js";

// A request made after an agent's key has ended is not that agent's: no later ending and no later undo takes it. No
// workspace here has an approval policy, so each request is there because an agent is supervised.
const t = approvalDb();

const supervised = {
  createdBy: U.editor,
  scopes: ["posts:schedule"],
  policy: { mode: "supervised" as const },
};

async function draft(client: Client, ws: string, o: { author?: string; savedBy?: string } = {}) {
  const channels = [await plantChannel(client, ws), await plantChannel(client, ws)];
  const planted = await plantPost(client, ws, { state: "draft", channels, editedBy: o.savedBy });
  if (o.author !== undefined)
    await client.query(
      "UPDATE app.posts SET author_kind = 'service', author_id = $2, origin_principal = $2 WHERE id = $1",
      [planted.post, o.author],
    );
  const [first, second] = planted.variants as [string, string];
  return { ws, post: planted.post, version: planted.version, first, second };
}

type Draft = Awaited<ReturnType<typeof draft>>;

// Two supervised agents, and a post of two channels: a person's the first agent saved, or the first agent's own.
const scene = (whose: "saved" | "own") =>
  t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const agent = await plantAgent(client, { ws, ...supervised });
    const other = await plantAgent(client, { ws, ...supervised });
    const post = await draft(
      client,
      ws,
      whose === "own" ? { author: agent.key, savedBy: agent.key } : { savedBy: agent.key },
    );
    const spare = await draft(client, ws, { author: other.key, savedBy: other.key });
    return { agent, other, post, spare };
  });

type Scene = Awaited<ReturnType<typeof scene>>;

const done = async (ctx: TenantCtx, sql: string, params: unknown[]) =>
  expect((await t.exec(ctx, sql, params)).error?.message).toBeUndefined();

const schedule = (ctx: TenantCtx, p: Draft, variant: string) =>
  done(ctx, SCHEDULE, [p.ws, p.post, [variant], p.version]);

const revoke = (key: string) =>
  done(asUser(U.owner), "SELECT app.revoke_api_key($1, $2, $3)", [key, requestId(), IP]);

const requestsOf = (p: Draft) =>
  t.rows(
    `SELECT r.state, ARRAY(SELECT jsonb_object_keys(r.variant_fingerprints) ORDER BY 1) AS channels
      FROM app.approval_requests AS r WHERE r.post_id = $1 AND r.state IN ('open', 'approved')`,
    [p.post],
  );

const channelOf = async (variant: string) =>
  (await t.rows("SELECT schedule_state FROM app.post_variants WHERE id = $1", [variant]))[0]?.schedule_state;

const openOf = async (p: Draft) =>
  (
    await t.rows(
      "SELECT id FROM app.approval_requests WHERE post_id = $1 AND state IN ('open', 'approved')",
      [p.post],
    )
  )[0]?.id as string;

const approve = async (p: Draft) =>
  done(
    seat(U.owner, p.ws),
    "SELECT outcome FROM app.decide_approval_step($1, $2, 'approve', NULL, $3::jsonb, $4, $5)",
    [p.ws, await openOf(p), FACTS, requestId(), IP],
  );

const undo = async (p: Draft) =>
  done(seat(U.owner, p.ws), "SELECT app.undo_approval_decision($1, $2, $3, $4)", [
    p.ws,
    await openOf(p),
    requestId(),
    IP,
  ]);

// The two things that close in a whole workspace afterwards: an undo there, then the other agent's end.
async function later(s: Scene) {
  await schedule(keySeat(s.other.key, s.spare.ws), s.spare, s.spare.first);
  await approve(s.spare);
  await undo(s.spare);
  await revoke(s.other.key);
}

const waits = (p: Draft) => [{ state: "open", channels: [p.first] }];

describe("a person's channel that waited beside an ended agent's", () => {
  it("waits in its own request, which a later undo and a later ending leave open", async () => {
    const s = await scene("saved");
    await schedule(seat(U.editor, s.post.ws), s.post, s.post.first);
    await schedule(keySeat(s.agent.key, s.post.ws), s.post, s.post.second);
    await revoke(s.agent.key);
    expect(await requestsOf(s.post)).toEqual(waits(s.post));
    await later(s);
    expect(await requestsOf(s.post)).toEqual(waits(s.post));
    expect(await channelOf(s.post.second)).toBe("draft");
  });
});

// The agent's own draft, which a person schedules once the agent's key is gone.
async function scheduledAfterTheEnd() {
  const s = await scene("own");
  await revoke(s.agent.key);
  await schedule(seat(U.editor, s.post.ws), s.post, s.post.first);
  return s;
}

describe("an ended agent's draft that a person schedules after the end", () => {
  it("stays asked for through a later undo and a later ending, and the person's approval sends it", async () => {
    const s = await scheduledAfterTheEnd();
    await later(s);
    expect(await requestsOf(s.post)).toEqual(waits(s.post));
    await approve(s.post);
    expect(await channelOf(s.post.first)).toBe("scheduled");
    const grants = await t.rows(
      "SELECT variant_id FROM app.approval_grants WHERE request_id = $1 AND revoked_at IS NULL",
      [await openOf(s.post)],
    );
    expect(grants).toEqual([{ variant_id: s.post.first }]);
  });

  it("is open again, not withdrawn, when its approval is undone", async () => {
    const s = await scheduledAfterTheEnd();
    await approve(s.post);
    await undo(s.post);
    expect(await requestsOf(s.post)).toEqual(waits(s.post));
    expect(await channelOf(s.post.first)).toBe("needs_approval");
  });
});

// One request names the ended agent's channel, asked for by a person after the end, and a live agent's channel.
describe("a request that names the channels of two agents", () => {
  it("drafts only the channel of the agent that ends after it was made", async () => {
    const s = await scheduledAfterTheEnd();
    await schedule(keySeat(s.other.key, s.post.ws), s.post, s.post.second);
    expect((await requestsOf(s.post))[0]?.channels).toHaveLength(2);
    await revoke(s.other.key);
    expect(await requestsOf(s.post)).toEqual(waits(s.post));
    expect([await channelOf(s.post.first), await channelOf(s.post.second)]).toEqual([
      "needs_approval",
      "draft",
    ]);
  });
});
