import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  dataOf,
  plantPost,
  postsPath,
  send,
  startWorld,
  type World,
} from "../../support/public-posts-world.js";

// The evidence and the attempts of a target are declared with their real types in the API document; the answer a
// caller gets carries every field as it did.

let w: World;
beforeAll(async () => {
  w = await startWorld();
}, 180_000);
afterAll(async () => {
  await w.fx.close();
});

describe("a published post with attempts and evidence", () => {
  it("answers both in full", async () => {
    const { post, variant } = await plantPost(w, "published");
    const operation = "(SELECT id, workspace_id FROM app.operations WHERE variant_id = $1) AS o";
    await w.fx.admin(async (a) => {
      await a.query(
        `INSERT INTO app.operation_attempts (workspace_id, operation_id, attempt_no, step, fencing_token,
           effect_started_at, effect, http_status, finished_at)
         SELECT o.workspace_id, o.id, 1, 'commit', 1, now(), 'confirmed', 201, now() FROM ${operation}`,
        [variant],
      );
      await a.query(
        `INSERT INTO app.operation_evidence (workspace_id, operation_id, kind, level, outcome_kind, external_id,
           permalink, source)
         SELECT o.workspace_id, o.id, 'verified', 'read_back', 'post', 'remote-1',
           'https://social.example.test/p/remote-1', 'adapter' FROM ${operation}`,
        [variant],
      );
    });
    const answer = await send(w, "GET", postsPath(w.ws, `/${post}`), {
      headers: { cookie: w.owner.cookie },
    });
    expect(answer.status).toBe(200);
    const [target] = (await dataOf(answer)).targets as Record<string, unknown>[];
    const time = expect.any(String);
    expect(target?.attempts).toEqual([
      {
        attempt_no: 1,
        step: "commit",
        effect: "confirmed",
        http_status: 201,
        error_class: null,
        started_at: time,
        finished_at: time,
      },
    ]);
    expect(target?.evidence).toEqual([
      {
        kind: "verified",
        level: "read_back",
        outcome_kind: "post",
        permalink: "https://social.example.test/p/remote-1",
        observed_at: time,
      },
    ]);
  }, 120_000);
});
