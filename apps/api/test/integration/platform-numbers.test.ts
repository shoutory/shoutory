import { withTenant } from "@shoutory/db/context";
import { createAppPool } from "@shoutory/db/pool";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { planting, plantSpace, plantTarget } from "../../../../packages/db/test/support/outcome-seed.js";
import { makeInstanceAdmin } from "../support/instance-admin.js";
import { signedUser } from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

const NUMBERS = "/api/v1/admin/platform-numbers";
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

let fx: Fixture;
let admin: { id: string; cookie: string };
let member: { id: string; cookie: string };
const seeded: string[] = [];

const plantPublished = (name: string) =>
  fx.admin(async (client) => {
    await planting(client, async () => {
      const space = await plantSpace(client, name);
      const post = await plantTarget(client, space, { text: `${name}-post-text` });
      seeded.push(space.org, space.workspace, space.channel, space.author, post.post, post.variant);
    });
  });

beforeAll(async () => {
  fx = await startFixture();
  admin = await signedUser(fx, "numbers-admin");
  await fx.admin((client) => makeInstanceAdmin(client, admin.id));
  member = await signedUser(fx, "numbers-member");
  await plantPublished("numbers-one");
  await plantPublished("numbers-two");
});
afterAll(() => fx.close());

const read = (query: string, cookie = admin.cookie) =>
  fx.request(`${NUMBERS}${query}`, { headers: cookie === "" ? {} : { cookie } });

describe("GET /api/v1/admin/platform-numbers", () => {
  it("is for an instance admin only: 401 with no session, 404 to anyone else", async () => {
    expect((await read("?window=7", "")).status).toBe(401);
    expect((await read("?window=7", member.cookie)).status).toBe(404);
  });

  it("is refused by the database too, to a person who is no instance admin", async () => {
    const pool = createAppPool(fx.db.url("app"), () => undefined);
    try {
      const straight = withTenant(pool, { principalKind: "user", principalId: member.id }, (tx) =>
        tx.query("SELECT app.platform_figures(now(), 7)"),
      );
      await expect(straight).rejects.toMatchObject({ code: "42501" });
    } finally {
      await pool.end();
    }
  });

  it.each(["7", "30", "all"])(
    "answers totals for the window %s, and no workspace, person or channel",
    async (window) => {
      const answer = await read(`?window=${window}`);
      expect(answer.status).toBe(200);
      const text = await answer.text();
      const { data } = JSON.parse(text) as { data: Record<string, unknown> };
      expect(Object.keys(data).sort()).toEqual([
        "as_of",
        "by_day",
        "by_network",
        "by_origin",
        "channels",
        "channels_to_reconnect",
        "files",
        "first_post",
        "has_endings",
        "organizations",
        "people",
        "posts",
        "scheduled",
        "stored_bytes",
        "workspaces",
      ]);
      expect(data).toMatchObject({ posts: { published: 2, success_rate: 1 }, has_endings: true });
      expect(Array.isArray(data.by_day)).toBe(window !== "all");
      expect(text).not.toMatch(UUID);
      for (const value of [...seeded, "numbers-one", "numbers-two", admin.id, "numbers-member"])
        expect(text).not.toContain(value);
    },
  );

  it.each(["", "?window=14", "?window=", "?window=7&workspace=x"])("refuses %j", async (query) => {
    const answer = await read(query);
    const { error } = (await answer.json()) as { error: { code: string } };
    expect([answer.status, error.code]).toEqual([400, "validation_failed"]);
  });
});
