import { randomUUID } from "node:crypto";
import { withSystem } from "@shoutory/db/context/system";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leaks } from "../../support/canary.js";
import { argsFor, call, keyFor, type McpWorld, startMcpWorld } from "../../support/mcp-world.js";
import { bearer, dataOf, postsPath, send, variantOf } from "../../support/public-posts-world.js";

// What a repeat of a request leaves at rest, and what it does when the first answer never reached the caller.
let w: McpWorld;
let key: string;
beforeAll(async () => {
  w = await startMcpWorld();
  key = (await keyFor(w, ["posts:read", "posts:schedule", "drafts:create", "channels:read"])).key;
}, 120_000);
afterAll(() => w.fx.close());

const rest = (path: string, name: string, body: unknown) =>
  send(w, "POST", path, { headers: { ...bearer(key), "idempotency-key": name }, body });
const draftOf = (text: string) => ({ draft: { variants: [variantOf(w.channel, text)] } });
const rowsOf = async (sql: string, params: unknown[] = []) =>
  w.fx.admin(async (client) => (await client.query(sql, params)).rows);

describe("the idempotency records", () => {
  it("hold neither a request's text nor the API key in the clear, after writes through REST and MCP", async () => {
    const canary = 'idempotency at-rest canary "one"';

    const made = await rest(postsPath(w.ws), `at-rest-${randomUUID()}`, draftOf(canary));
    const tool = await call(w, key, "create_draft", {
      ...argsFor("create_draft", w.ws, w.channel),
      text: canary,
    });

    expect([made.status, tool.data?.outcome]).toEqual([201, "drafted"]);
    const stored = await rowsOf("SELECT to_jsonb(k)::text AS row FROM app.idempotency_keys AS k");
    expect(stored.length).toBeGreaterThanOrEqual(2);
    const everything = stored.map((one) => one.row as string).join("\n");
    expect(leaks(everything, [canary, key, key.slice(-32)])).toEqual([]);
  });
});

describe("a create and a schedule whose answers are lost and sent again", () => {
  it("end in one post and, when it falls due, one publish operation", async () => {
    const text = "sent twice, published once";
    const create = () => rest(postsPath(w.ws), "lost-create-1", draftOf(text));

    await create();
    const post = (await dataOf(await create())).id as string;
    const schedule = () =>
      rest(postsPath(w.ws, `/${post}/schedule`), "lost-schedule-1", { local_due: "2099-01-05T09:00" });
    const first = await schedule();
    const again = await schedule();
    expect([first.status, again.status, again.headers.get("idempotent-replayed")]).toEqual([
      200,
      200,
      "true",
    ]);
    const posts = await rowsOf(
      `SELECT DISTINCT p.id FROM app.posts AS p JOIN app.post_variants AS v ON v.post_id = p.id
       WHERE p.workspace_id = $1 AND v.text = $2`,
      [w.ws, text],
    );
    expect(posts).toEqual([{ id: post }]);

    await rowsOf("UPDATE app.post_variants SET due_at = now() - interval '1 minute' WHERE post_id = $1", [
      post,
    ]);
    const admit = () =>
      withSystem(w.fx.db.pool("worker"), "ledger", (tx) =>
        tx.query("SELECT * FROM app.admit_due_targets(100, $1::jsonb)", [
          JSON.stringify({ fixture_oauth: { margin_seconds: 300, lease_seconds: { publish: 60 } } }),
        ]),
      );
    await admit();
    await admit();
    const operations = await rowsOf(
      `SELECT o.kind FROM app.operations AS o JOIN app.post_variants AS v ON v.id = o.variant_id
       WHERE v.post_id = $1`,
      [post],
    );
    expect(operations).toEqual([{ kind: "publish" }]);
  });
});
