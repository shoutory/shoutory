import { randomUUID } from "node:crypto";
import { withSystem } from "@shoutory/db/context/system";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type McpWorld, startMcpWorld } from "../support/mcp-world.js";
import { DEVICE_COOKIE, plantPortal } from "../support/portal.js";
import { errorOf, plantPost } from "../support/public-posts-world.js";
import { seedChannel } from "../support/tenancy.js";

let w: McpWorld;
beforeAll(async () => {
  w = await startMcpWorld();
}, 120_000);
afterAll(() => w.fx.close());

const path = (workspace: string) => `/api/v1/workspaces/${workspace}/attention`;
const ask = (cookie: string, workspace: string) =>
  w.fx.request(path(workspace), { method: "GET", headers: { cookie } });

interface Item {
  event: string;
  message: { en: string; ar: string };
  next_step: { en: string; ar: string };
  fix: string;
  subject: { id: string };
}
const itemsOf = async (answer: Response) => ((await answer.json()) as { data: { items: Item[] } }).data.items;

describe("the attention list of a workspace", () => {
  it("lists a failed post with its message in both languages and its fix page, to a Viewer as well", async () => {
    const planted = await plantPost(w, "draft", { workspace: w.wsA, channel: w.channel, author: w.editor });
    await w.fx.admin((client) =>
      client.query("UPDATE app.posts SET status = 'failed' WHERE id = $1", [planted.post]),
    );
    const [asViewer, asOwner] = await Promise.all([ask(w.viewer.cookie, w.wsA), ask(w.owner.cookie, w.wsA)]);
    expect([asViewer.status, asOwner.status]).toEqual([200, 200]);
    const item = (await itemsOf(asViewer)).find((one) => one.subject.id === planted.post);
    expect(item?.event).toBe("post.needs_a_person");
    expect(item?.fix).toBe("posts");
    expect([item?.message.en, item?.message.ar, item?.next_step.en, item?.next_step.ar].map(Boolean)).toEqual(
      [true, true, true, true],
    );
  });

  it("shows a reconnect item to an Admin and none to a Viewer, who still gets the list", async () => {
    const before = await w.fx.admin(
      async (client) =>
        (await client.query("SELECT connection_state FROM app.channels WHERE id = $1", [w.channel])).rows[0]
          .connection_state as string,
    );
    await w.fx.admin((client) =>
      client.query("UPDATE app.channels SET connection_state = 'needs_reconnect' WHERE id = $1", [w.channel]),
    );
    try {
      const [asViewer, asAdmin] = await Promise.all([
        ask(w.viewer.cookie, w.wsA),
        ask(w.admin.cookie, w.wsA),
      ]);
      const events = async (answer: Response) => (await itemsOf(answer)).map((one) => one.event);
      expect(asViewer.status).toBe(200);
      expect(await events(asViewer)).not.toContain("channel.needs_reconnect");
      expect(await events(asAdmin)).toContain("channel.needs_reconnect");
    } finally {
      await w.fx.admin((client) =>
        client.query("UPDATE app.channels SET connection_state = $2 WHERE id = $1", [w.channel, before]),
      );
    }
  });

  it("is not read by a member of another workspace or by a portal session, and never shows another workspace's post", async () => {
    const other = await plantPost(w, "draft", { workspace: w.wsB, channel: w.channelB, author: w.owner });
    await w.fx.admin((client) =>
      client.query("UPDATE app.posts SET status = 'failed' WHERE id = $1", [other.post]),
    );
    const foreign = await ask(w.foreign.cookie, w.wsA);
    const portal = await plantPortal(w.fx, w.org, w.owner.id, { state: "consumed", workspace: w.wsA });
    const viaPortal = await ask(`${DEVICE_COOKIE}=${portal.device}`, w.wsA);
    const own = JSON.stringify(await itemsOf(await ask(w.owner.cookie, w.wsA)));
    expect([foreign.status, (await errorOf(foreign))?.code]).toEqual([404, "not_found"]);
    expect([401, 403, 404]).toContain(viaPortal.status);
    expect(own).not.toContain(other.post);
  });
});

const FACTS = JSON.stringify({
  fixture_oauth: { margin_seconds: 300, lease_seconds: { publish: 60, delete: 60, edit: 60 } },
});
const rowsOf = (sql: string, params: unknown[] = []) =>
  w.fx.admin(async (client) => (await client.query(sql, params)).rows);
const admit = () =>
  withSystem(w.fx.db.pool("worker"), "ledger", (tx) =>
    tx.query("SELECT * FROM app.admit_due_targets(100, $1::jsonb)", [FACTS]),
  );

async function plantDue(state: string): Promise<{ post: string; variant: string }> {
  const channel = await seedChannel(w.fx, w.wsA, state, `born-${randomUUID()}`, "fixture_oauth");
  const planted = await plantPost(w, "scheduled", { workspace: w.wsA, channel, author: w.editor });
  await w.fx.admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query("UPDATE app.post_variants SET due_at = now() - interval '1 minute' WHERE id = $1", [
      planted.variant,
    ]);
    await client.query("COMMIT");
  });
  return planted;
}

const needsCheck = async () => {
  const answer = await w.fx.request(`/api/v1/organizations/${w.org}/all-clients`, {
    method: "GET",
    headers: { cookie: w.owner.cookie },
  });
  const rows = ((await answer.json()) as { data: { workspace_id: string; needs_check: number }[] }).data;
  return rows.find((row) => row.workspace_id === w.wsA)?.needs_check ?? -1;
};

describe("a post held after a restore", () => {
  it("is listed and counted until a person decides, although its status still says scheduled", async () => {
    const planted = await plantPost(w, "scheduled", {
      workspace: w.wsA,
      channel: w.channel,
      author: w.editor,
    });
    const before = await needsCheck();
    await rowsOf("UPDATE app.post_variants SET restore_held_at = now() WHERE id = $1", [planted.variant]);
    const listed = (await itemsOf(await ask(w.owner.cookie, w.wsA))).map((one) => one.subject.id);
    expect(listed).toContain(planted.post);
    expect(await needsCheck()).toBe(before + 1);
  });
});

describe("a send that admission creates already held", () => {
  // [channel state, the state the operation is born in, the other channel state and the move removed from the
  // transition table so that one refused target sends the whole batch down the one-by-one road]
  const BORN: [string, string, string, string][] = [
    ["needs_reconnect", "blocked_reconnect", "disabled", "paused"],
    ["disabled", "paused", "needs_reconnect", "blocked_reconnect"],
  ];

  it.each(BORN.flatMap((row) => [false, true].map((oneByOne) => [...row, oneByOne] as const)))(
    "on a %s channel (born %s; refused neighbour %s/%s: %s) is counted on the post, Home and all clients",
    async (state, born, otherState, otherMove, oneByOne) => {
      const before = await needsCheck();
      const move = ["none", otherMove, "S"];
      const where = "WHERE from_state = $1 AND to_state = $2 AND actor = $3";
      const saved = oneByOne ? await rowsOf(`SELECT * FROM app.ledger_transitions ${where}`, move) : [];
      if (oneByOne) {
        await plantDue(otherState);
        await rowsOf(`DELETE FROM app.ledger_transitions ${where}`, move);
      }
      let target: { post: string; variant: string };
      try {
        target = await plantDue(state);
        await admit();
      } finally {
        for (const row of saved) {
          await rowsOf(
            "INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES ($1, $2, $3, $4, $5, $6)",
            [row.row_no, row.from_state, row.to_state, row.actor, row.guard, row.bumps_fence],
          );
        }
      }
      const [found] = await rowsOf(
        `SELECT o.state, v.schedule_state, p.status FROM app.post_variants v
         JOIN app.posts p ON p.id = v.post_id JOIN app.operations o ON o.variant_id = v.id WHERE v.id = $1`,
        [target.variant],
      );
      expect(found).toEqual({ state: born, schedule_state: "held", status: "needs_attention" });
      const home = await itemsOf(await ask(w.owner.cookie, w.wsA));
      expect(home.map((item) => item.subject.id)).toContain(target.post);
      expect(await needsCheck()).toBe(before + 1);
    },
  );
});
