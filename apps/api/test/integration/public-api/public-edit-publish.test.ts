import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { keyFor, type McpWorld, startMcpWorld } from "../../support/mcp-world.js";
import {
  bearer,
  dataOf,
  idem,
  type Minted,
  type Planted,
  plantPost,
  postsPath,
  send,
  variantOf,
} from "../../support/public-posts-world.js";

// Publish now and the edit of a live post through a key: neither sends a version the caller did not read, and neither
// passes approval or what the agent may do.
let w: McpWorld;
beforeAll(async () => {
  w = await startMcpWorld();
  await w.fx.admin(async (client) => {
    const policy = (
      await client.query("INSERT INTO app.approval_policies (workspace_id) VALUES ($1) RETURNING id", [w.ws])
    ).rows[0].id as string;
    const step = (
      await client.query(
        `INSERT INTO app.approval_policy_steps (workspace_id, policy_id, step_no, kind, min_approvals)
         VALUES ($1, $2, 1, 'members', 1) RETURNING id`,
        [w.ws, policy],
      )
    ).rows[0].id as string;
    await client.query(
      "INSERT INTO app.approval_step_approvers (workspace_id, step_id, user_id) VALUES ($1, $2, $3)",
      [w.ws, step, w.owner.id],
    );
  });
}, 120_000);
afterAll(() => w.fx.close());

// An administrator is never marked and an editor cannot make keys, so the marked person is the key's maker, moved to
// Editor after the key exists.
const marked = (on: boolean) =>
  w.fx.admin((c) =>
    c.query(
      `UPDATE app.workspace_members SET needs_approval = $3,
         role_id = (SELECT id FROM app.roles WHERE workspace_id IS NULL AND key = $4)
       WHERE workspace_id = $1 AND user_id = $2`,
      [w.ws, w.admin.id, on, on ? "editor" : "admin"],
    ),
  );
afterEach(() => marked(false));

const sender = () => keyFor(w, ["posts:read", "drafts:create", "posts:schedule"], { creator: w.admin });
const EDITED = "Edited by a key";
const post = (p: Planted, k: Minted, way: "publish" | "edit", headers: Record<string, string> = {}) =>
  send(w, "POST", postsPath(p.workspace, `/${p.post}/${way}`), {
    headers: { ...bearer(k.key), ...idem(), "if-match": `"${p.version}"`, ...headers },
    body: way === "edit" ? { draft: { variants: [variantOf(w.channel, EDITED)] } } : {},
  });
const state = async (p: Planted) =>
  w.fx.admin(async (client) => {
    const variant = (
      await client.query("SELECT schedule_state, text FROM app.post_variants WHERE id = $1", [p.variant])
    ).rows[0] as { schedule_state: string; text: string };
    const edits = await client.query("SELECT 1 FROM app.operations WHERE variant_id = $1 AND kind = 'edit'", [
      p.variant,
    ]);
    const versions = await client.query("SELECT 1 FROM app.post_versions WHERE post_id = $1", [p.post]);
    return { ...variant, edits: edits.rowCount, versions: versions.rowCount };
  });

type Sender = "a marked person's key" | "a supervised agent" | "a direct key" | "a key without publish_now";
const SENDERS: Sender[] = [
  "a marked person's key",
  "a supervised agent",
  "a direct key",
  "a key without publish_now",
];
async function as(who: Sender): Promise<Minted> {
  const k = await sender();
  if (who === "a marked person's key") await marked(true);
  if (who === "a supervised agent")
    await w.fx.admin((c) =>
      c.query("UPDATE app.agent_policies SET mode = 'supervised' WHERE api_key_id = $1", [k.id]),
    );
  if (who === "a key without publish_now")
    await w.fx.admin((c) =>
      c.query(
        "UPDATE app.agent_policies SET allowed_kinds = ARRAY['create_draft', 'schedule'] WHERE api_key_id = $1",
        [k.id],
      ),
    );
  return k;
}
const held = (who: Sender) => who === "a marked person's key" || who === "a supervised agent";

describe("S the gate, by sender and by way of sending", () => {
  it.each(SENDERS)("S publish by %s", async (who) => {
    const p = await plantPost(w, "draft");
    const answer = await post(p, await as(who), "publish");
    if (who === "a key without publish_now") {
      expect([answer.status, (await state(p)).schedule_state]).toEqual([403, "draft"]);
      return;
    }
    const outcome = held(who) ? "needs_approval" : "scheduled";
    expect([answer.status, (await dataOf(answer)).outcome]).toEqual([200, outcome]);
  });

  it.each(SENDERS)("S edit by %s", async (who) => {
    const p = await plantPost(w, "published");
    const answer = await post(p, await as(who), "edit");
    const after = await state(p);
    if (who === "a key without publish_now") {
      expect([answer.status, after.edits, after.versions]).toEqual([403, 0, 1]);
      return;
    }
    const outcome = answer.ok ? (await dataOf(answer)).outcome : undefined;
    expect([answer.status, outcome, after.edits, after.text === EDITED]).toEqual(
      held(who) ? [200, "needs_approval", 0, false] : [200, "ok", 1, true],
    );
  });
});

describe("S a key sends only the version it read, once", () => {
  it("S publish with an old If-Match answers 412 and schedules nothing", async () => {
    const p = await plantPost(w, "draft");
    const stale = await post(p, await sender(), "publish", { "if-match": `"${randomUUID()}"` });
    expect([stale.status, (await state(p)).schedule_state]).toEqual([412, "draft"]);
  });

  it("S edit of another workspace's post answers 404, and of an old version 412", async () => {
    const k = await sender();
    const theirs = await plantPost(w, "published", { workspace: w.other });
    const mine = await plantPost(w, "published");
    const foreign = await post({ ...theirs, workspace: w.ws }, k, "edit");
    const stale = await post(mine, k, "edit", { "if-match": `"${randomUUID()}"` });
    expect([foreign.status, stale.status]).toEqual([404, 412]);
    expect([(await state(theirs)).edits, (await state(mine)).edits]).toEqual([0, 0]);
  });

  it("a waiting edit names the current version, to be sent next, and its request", async () => {
    const p = await plantPost(w, "published");
    const answer = await post(p, await as("a supervised agent"), "edit");
    const body = await dataOf(answer);
    expect([answer.status, body.version_id, answer.headers.get("etag")]).toEqual([
      200,
      p.version,
      `"${p.version}"`,
    ]);
    expect(body.request_id).toEqual(expect.any(String));
  });

  it("S edit sent twice under one Idempotency-Key writes one version and one operation", async () => {
    const k = await sender();
    const p = await plantPost(w, "published");
    const same = idem();
    const first = await post(p, k, "edit", same);
    const again = await post(p, k, "edit", same);
    expect([first.status, again.status, again.headers.get("idempotent-replayed")]).toEqual([
      200,
      200,
      "true",
    ]);
    expect(await dataOf(again)).toEqual(await dataOf(first));
    expect(await state(p)).toMatchObject({ edits: 1, versions: 2 });
  });
});
