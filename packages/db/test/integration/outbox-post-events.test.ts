import { randomUUID } from "node:crypto";
import { allowedPayload } from "@shoutory/core/events/catalog";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";
import { seedMembers, U, WA } from "../support/members-seed.js";

// A post says when it was created, when it became scheduled and when only some of its parts were published.
const env = readTestEnv();
let db: TestDatabase;
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);

async function plant(status: string): Promise<string> {
  const id = randomUUID();
  await admin((client) =>
    client.query(
      "INSERT INTO app.posts (id, workspace_id, author_kind, author_id, status) VALUES ($1, $2, 'user', $3, $4)",
      [id, WA, U.editor, status],
    ),
  );
  return id;
}
const move = (id: string, status: string) =>
  admin((client) => client.query("UPDATE app.posts SET status = $2 WHERE id = $1", [id, status]));
const typesOf = (id: string) =>
  admin(async (client) =>
    (
      await client.query("SELECT type FROM app.outbox WHERE payload->>'post_id' = $1 ORDER BY type", [id])
    ).rows.map((row) => row.type),
  );

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await admin((client) => seedMembers(client));
});
afterAll(() => db.drop());

describe("the events of a post", () => {
  it.each([
    ["draft", [], ["post.created"]],
    ["scheduled", [], ["post.created", "post.scheduled"]],
    ["draft", ["scheduled", "scheduled", "publishing"], ["post.created", "post.scheduled"]],
    [
      "publishing",
      ["partially_published", "partially_published"],
      ["post.created", "post.partially_published"],
    ],
  ])("a post created %s and moved through %j writes %j", async (start, moves, types) => {
    const id = await plant(start);
    for (const status of moves) await move(id, status);
    expect(await typesOf(id)).toEqual(types);
  });

  // The status a post passes through in each flow. Only the first scheduling says it was scheduled.
  const once = ["post.created", "post.scheduled"];
  it.each([
    ["publish now", "draft", ["scheduled", "publishing"], once],
    ["approval", "draft", ["in_review", "approved", "scheduled"], once],
    ["requested changes", "changes_requested", ["scheduled"], once],
    ["pause and resume", "draft", ["scheduled", "needs_attention", "scheduled"], once],
    ["a channel reconnected", "draft", ["scheduled", "publishing", "needs_attention", "scheduled"], once],
    ["a retry chosen by a person", "needs_attention", ["scheduled"], ["post.created"]],
    ["a later part still waiting", "publishing", ["scheduled"], ["post.created"]],
  ])("%s", async (_flow, start, moves, types) => {
    const id = await plant(start);
    for (const status of moves) await move(id, status);
    expect(await typesOf(id)).toEqual(types);
  });

  it("says a post is partly published again when it returns to that state", async () => {
    const id = await plant("publishing");
    for (const status of ["partially_published", "needs_attention", "partially_published"])
      await move(id, status);
    expect(await typesOf(id)).toEqual(["post.created", ...Array(2).fill("post.partially_published")]);
  });
});

describe("what one transaction leaves", () => {
  const together = (start: string | null, moves: string[]) =>
    admin(async (client) => {
      const id = start === null ? randomUUID() : await plant(start);
      await client.query("BEGIN");
      if (start === null)
        await client.query(
          "INSERT INTO app.posts (id, workspace_id, author_kind, author_id, status) VALUES ($1, $2, 'user', $3, 'scheduled')",
          [id, WA, U.editor],
        );
      for (const status of moves)
        await client.query("UPDATE app.posts SET status = $2 WHERE id = $1", [id, status]);
      await client.query("COMMIT");
      return id;
    });
  const scheduledOf = async (id: string) =>
    (await typesOf(id)).filter((type) => type === "post.scheduled").length;

  it.each([
    ["scheduled and sent on to review", "draft", ["scheduled", "in_review"], 0],
    ["inserted scheduled and sent on to review", null, ["in_review"], 0],
    ["scheduled, reviewed and scheduled again", "draft", ["scheduled", "in_review", "scheduled"], 1],
    ["scheduled", "draft", ["scheduled"], 1],
  ])("in one transaction, a post %s says it was scheduled %#", async (_flow, start, moves, times) => {
    expect(await scheduledOf(await together(start, moves))).toBe(times);
  });

  it("says a post was scheduled once it is approved in a later transaction", async () => {
    const id = await together("draft", ["scheduled", "in_review"]);
    await move(id, "approved");
    await move(id, "scheduled");
    expect(await scheduledOf(id)).toBe(1);
  });
});

describe("the row a change of a post leaves", () => {
  it("writes a payload that a webhook body carries whole", async () => {
    const id = await plant("publishing");
    await move(id, "partially_published");
    const written = await admin(
      async (client) =>
        (await client.query("SELECT type, payload FROM app.outbox WHERE payload->>'post_id' = $1", [id]))
          .rows,
    );
    expect(written).toHaveLength(2);
    for (const { type, payload } of written) expect(allowedPayload(type, payload)).toEqual(payload);
  });

  it("a rolled back change writes no row", async () => {
    const id = await plant("draft");
    await admin(async (client) => {
      await client.query("BEGIN");
      await client.query("UPDATE app.posts SET status = 'scheduled' WHERE id = $1", [id]);
      await client.query("ROLLBACK");
    });
    expect(await typesOf(id)).toEqual(["post.created"]);
  });
});
