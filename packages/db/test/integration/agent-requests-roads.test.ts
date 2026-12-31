import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import { plantAgent } from "../support/agent-seed.js";
import { approvalDb, IP, requestId } from "../support/approval-db.js";
import {
  freshWorkspace,
  makeAgentPost,
  plantPolicy,
  plantPost,
  plantRequest,
} from "../support/approval-seed.js";
import { plantUser } from "../support/custom-roles-seed.js";
import { jobAs } from "../support/erasure-seed.js";
import { OA, U } from "../support/members-seed.js";

const t = approvalDb();

// Each way a person's keys are ended without the person removing anything themselves.
type Road = "hand-over" | "replayed hand-over" | "replayed organization removal";
const ROADS: Road[] = ["hand-over", "replayed hand-over", "replayed organization removal"];
const DIGEST = "digest-of-a-mailed-link-2";

// The person whose keys end: a member of the workspace, or an organization admin who holds no row in it.
async function plantPerson(client: Client, ws: string, road: Road): Promise<string> {
  const { id } = await plantUser(client, "road");
  if (road === "replayed organization removal") {
    await client.query(
      "INSERT INTO app.organization_members (organization_id, user_id, org_role) VALUES ($1, $2, 'admin')",
      [OA, id],
    );
    return id;
  }
  await client.query(
    `INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
     SELECT $1, $2, id FROM app.roles WHERE workspace_id IS NULL AND key = 'editor'`,
    [ws, id],
  );
  await client.query('UPDATE auth."user" SET email_verified = false WHERE id = $1', [id]);
  await client.query(
    `INSERT INTO auth.verification (identifier, value, expires_at)
     VALUES ('choose-password:' || $1::text, $2, now() + interval '1 hour')`,
    [id, DIGEST],
  );
  return id;
}

// An open request the person's agent asked for, beside an open request a person asked for.
async function scene(road: Road) {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const person = await plantPerson(client, ws, road);
    const { key, policy: agentPolicy } = await plantAgent(client, { ws, createdBy: person });
    const { policy, plan } = await plantPolicy(client, ws);
    const agentPost = await plantPost(client, ws, { author: key });
    await makeAgentPost(client, agentPost.post, key);
    const agents = await plantRequest(client, ws, { planted: agentPost, policy, plan, requestedBy: key });
    await client.query("UPDATE app.approval_requests SET agent_policy_id = $2 WHERE id = $1", [
      agents,
      agentPolicy,
    ]);
    const ownPost = await plantPost(client, ws);
    const own = await plantRequest(client, ws, { planted: ownPost, policy, plan, requestedBy: U.editor });
    return { person, key, agents, own };
  });
}

const walk = async (road: Road, person: string) => {
  if (road === "hand-over") {
    const args = [person, DIGEST, "hash-of-a-chosen-password", requestId(), IP];
    return t.exec(null, "SELECT app.choose_password_confirm($1, $2, $3, $4, $5) AS done", args, "auth");
  }
  const left = road === "replayed organization removal";
  return t.exec(
    jobAs("restore"),
    "SELECT app.restore_access($1, $2, $3, NULL, $4, $5, $6, '{}'::jsonb)",
    [
      randomUUID(),
      left ? "organization.member_removed" : "auth.account_handover",
      left ? OA : null,
      left ? "member" : "user",
      person,
      person,
    ],
    "worker",
  );
};

describe("an agent's open requests when its person's keys end", () => {
  it.each(ROADS)(
    "each of the three roads leaves no open agent request, and a person's own request stays: %s",
    async (road) => {
      const s = await scene(road);
      expect((await walk(road, s.person)).error?.message).toBeUndefined();
      // The road ran: the person's key is over.
      expect(
        await t.rows("SELECT revoked_at IS NOT NULL AS over FROM app.api_keys WHERE id = $1", [s.key]),
      ).toEqual([{ over: true }]);
      const stateOf = async (request: string) =>
        (await t.rows("SELECT state FROM app.approval_requests WHERE id = $1", [request]))[0]?.state;
      expect([await stateOf(s.agents), await stateOf(s.own)]).toEqual(["withdrawn", "open"]);
    },
  );
});
