import { randomUUID } from "node:crypto";
import type { Client, PoolClient } from "pg";
import { describe, expect, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import { plantAgent } from "../support/agent-seed.js";
import { approvalDb, IP, requestId, SCHEDULE } from "../support/approval-db.js";
import { freshWorkspace, plantChannel, plantPolicy, plantPost } from "../support/approval-seed.js";
import { keySeat } from "../support/key-seed.js";
import { asUser, U } from "../support/members-seed.js";
import { holdThenRace, openTx } from "../support/race.js";

// An agent's write and the end of the key or grant it writes with, on two connections: whichever comes second waits,
// so no request of an ended agent is ever left open.
const t = approvalDb();

interface Agent {
  ctx: TenantCtx;
  ws: string;
  post: string;
  version: string;
  /** The statement with which a person ends what the agent writes with, and its id. */
  end: readonly [string, string];
}

async function draft(client: Client, ws: string, author: string) {
  const channel = await plantChannel(client, ws);
  const planted = await plantPost(client, ws, { author, state: "draft", channels: [channel] });
  await client.query("UPDATE app.posts SET author_kind = 'service', origin_principal = $2 WHERE id = $1", [
    planted.post,
    author,
  ]);
  return { post: planted.post, version: planted.version };
}

const keyAgent = (): Promise<Agent> =>
  t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    await plantPolicy(client, ws);
    const { key } = await plantAgent(client, {
      ws,
      createdBy: U.editor,
      scopes: ["posts:schedule", "drafts:create"],
      policy: { mode: "supervised" },
    });
    const end = ["SELECT app.revoke_api_key($1, $2, $3)", key] as const;
    return { ctx: keySeat(key, ws), ws, end, ...(await draft(client, ws, key)) };
  });

async function connect(client: Client, ws: string): Promise<string> {
  const app = `held-app-${randomUUID()}`;
  await client.query(
    "INSERT INTO auth.oauth_client (client_id, redirect_uris) VALUES ($1, '{https://client.example.test/cb}')",
    [app],
  );
  const grant = await client.query(
    `INSERT INTO app.oauth_workspace_grants (client_id, user_id, workspace_id, scopes)
     VALUES ($1, $2, $3, '{posts:schedule}') RETURNING id`,
    [app, U.editor, ws],
  );
  await client.query(
    `INSERT INTO app.agent_policies (workspace_id, oauth_grant_id, mode, daily_post_cap, allowed_kinds)
     VALUES ($1, $2, 'supervised', 3, '{schedule}')`,
    [ws, grant.rows[0].id],
  );
  return grant.rows[0].id as string;
}

const appAgent = (): Promise<Agent> =>
  t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    await plantPolicy(client, ws);
    const grant = await connect(client, ws);
    const end = ["SELECT app.revoke_oauth_grant($1, $2, $3)", grant] as const;
    return { ctx: keySeat(grant, ws, "oauth_client"), ws, end, ...(await draft(client, ws, grant)) };
  });

const schedule = (a: Agent, client: PoolClient) => client.query(SCHEDULE, [a.ws, a.post, null, a.version]);
const end = (a: Agent, client: PoolClient) => client.query(a.end[0], [a.end[1], requestId(), IP]);

async function race(a: Agent, order: "write first" | "end first") {
  const writer = await openTx(t.pool("app"), a.ctx);
  const ender = await openTx(t.pool("app"), asUser(U.owner));
  return order === "write first"
    ? holdThenRace(t.rows, writer, ender, (client, n) => (n === 1 ? schedule : end)(a, client))
    : holdThenRace(t.rows, ender, writer, (client, n) => (n === 1 ? end : schedule)(a, client));
}

const requestsOf = (a: Agent) =>
  t.rows("SELECT state, closed_reason AS why FROM app.approval_requests WHERE post_id = $1", [a.post]);

const AGENTS = [
  ["an API key", keyAgent, 20],
  ["a connected app's grant", appAgent, 1],
] as const;

// Twenty rounds, each on a workspace of its own, take longer than one row's default.
describe.each(AGENTS)("an agent's write and the end of %s", { timeout: 60_000 }, (_name, plant, rounds) => {
  it("the write holds: the end waits for it and then closes its request", async () => {
    for (let round = 0; round < rounds; round++) {
      const a = await plant();
      expect((await race(a, "write first")).secondError).toBeUndefined();
      expect(await requestsOf(a)).toEqual([{ state: "withdrawn", why: "agent_revoked" }]);
    }
  });

  it("the end comes first: the write waits for it, is refused and leaves no request", async () => {
    for (let round = 0; round < rounds; round++) {
      const a = await plant();
      expect((await race(a, "end first")).secondError).toMatchObject({ code: "42501" });
      expect(await requestsOf(a)).toEqual([]);
    }
  });
});
