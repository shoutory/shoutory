import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import { approvalDb } from "../support/approval-db.js";
import { freshWorkspace, plantChannel, plantPost, seat } from "../support/approval-seed.js";
import { U } from "../support/members-seed.js";

// Who the activity of a post is answered to. No route lets a portal or a job reach it, so the database itself is asked.
const t = approvalDb();

const SQL = "SELECT action FROM app.post_activity($1, $2, now())";

async function home() {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const channel = await plantChannel(client, ws);
    const planted = await plantPost(client, ws, { channels: [channel], state: "draft" });
    return { ws, post: planted.post };
  });
}

const PORTAL = (ws: string): TenantCtx => ({
  principalKind: "portal",
  portalGrantId: randomUUID(),
  workspaceIds: [ws],
});
const JOB = (ws: string): TenantCtx => ({
  principalKind: "job",
  principalId: randomUUID(),
  workspaceIds: [ws],
  jobPurpose: "maintenance",
});
const UNKNOWN_KEY = (ws: string): TenantCtx => ({
  principalKind: "service",
  serviceKind: "api_key",
  principalId: randomUUID(),
  workspaceIds: [ws],
});

describe("app.post_activity", () => {
  it("answers a member who may view posts", async () => {
    const { ws, post } = await home();
    const answer = await t.exec(seat(U.viewer, ws), SQL, [ws, post]);
    expect(answer.rows).toEqual([{ action: "post.created" }]);
  });

  it("answers nothing for a post of another workspace named through one's own", async () => {
    const [{ post }, own] = [await home(), await home()];
    const answer = await t.exec(seat(U.viewer, own.ws), SQL, [own.ws, post]);
    expect(answer.rows).toEqual([]);
  });

  it.each([
    ["a portal principal", PORTAL],
    ["a job", JOB],
    ["a key that does not exist", UNKNOWN_KEY],
  ])("refuses %s", async (_who, ctx) => {
    const { ws, post } = await home();
    expect((await t.exec(ctx(ws), SQL, [ws, post])).error?.code).toBe("42501");
  });
});
