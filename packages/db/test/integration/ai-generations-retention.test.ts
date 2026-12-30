import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { approvalDb } from "../support/approval-db.js";
import { freshWorkspace, plantPost } from "../support/approval-seed.js";

const t = approvalDb();

const MARK = { level: "full", generation_ids: ["0190a000-0000-7000-8000-000000000001"] };

describe("the 30 days an AI answer is kept", () => {
  it("purges an answer past them, keeps a younger one, and leaves the mark on the post", async () => {
    const made = await t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      const planted = await plantPost(client, ws, { state: "scheduled" });
      await client.query("UPDATE app.post_variants SET ai_assisted = $2::jsonb WHERE post_id = $1", [
        planted.post,
        JSON.stringify(MARK),
      ]);
      const [old, young] = [randomUUID(), randomUUID()];
      await client.query(
        `INSERT INTO app.ai_generations (id, workspace_id, ai_call_id, purpose, client_request_id, prompt_hash,
           created_at)
         SELECT a.id, $1, uuidv7(), 'rewrite', uuidv7(), sha256('prompt'), now() - make_interval(days => a.age)
           FROM (VALUES ($2::uuid, 31), ($3::uuid, 29)) AS a (id, age)`,
        [ws, old, young],
      );
      return { ws, post: planted.post, young };
    });
    const purged = await t.exec(
      { principalKind: "job", jobPurpose: "maintenance" },
      "SELECT removed FROM app.purge_expired('app.ai_generations')",
      [],
      "worker",
    );
    expect(purged.error).toBeUndefined();
    expect(await t.rows("SELECT id FROM app.ai_generations WHERE workspace_id = $1", [made.ws])).toEqual([
      { id: made.young },
    ]);
    expect(await t.rows("SELECT ai_assisted FROM app.post_variants WHERE post_id = $1", [made.post])).toEqual(
      [{ ai_assisted: MARK }],
    );
  });
});
