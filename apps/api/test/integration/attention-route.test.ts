import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type McpWorld, startMcpWorld } from "../support/mcp-world.js";
import { DEVICE_COOKIE, plantPortal } from "../support/portal.js";
import { errorOf, plantPost } from "../support/public-posts-world.js";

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
