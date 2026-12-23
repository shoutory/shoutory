import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import { approvalDb, IP, requestId } from "../support/approval-db.js";
import { freshWorkspace } from "../support/approval-seed.js";
import { digest, plantHolder, plantOrgScene, plantUser } from "../support/custom-roles-seed.js";
import { asUser } from "../support/members-seed.js";

// A person the server admin suspended counts as absent: nothing is decided, sent or let in under their name. Each
// surface has its own case, so that one left open cannot hide behind another.
const t = approvalDb();

const suspend = (client: Client, user: string) =>
  client.query('UPDATE auth."user" SET suspended_at = now() WHERE id = $1', [user]);

async function holder(role: string) {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    return { ws, person: await plantHolder(client, ws, role) };
  });
}

describe("an invitation a suspended person sent", () => {
  it("is not accepted into a workspace", async () => {
    const { ws, person } = await holder("admin");
    const token = digest();
    const invitee = await t.admin(async (client) => {
      const made = await plantUser(client, "suspended-invitee");
      await client.query(
        `INSERT INTO app.invitations (workspace_id, email, role_id, token_hash, invited_by, expires_at)
         VALUES ($1, $2, (SELECT id FROM app.roles WHERE workspace_id IS NULL AND key = 'editor'), $3, $4,
           now() + interval '1 day')`,
        [ws, made.email, token, person.id],
      );
      await suspend(client, person.id);
      return made;
    });
    const answer = await t.exec(asUser(invitee.id), "SELECT app.invitation_accept($1, $2, $3)", [
      token,
      requestId(),
      IP,
    ]);
    expect(answer.error?.message).toBe("invitation_accept: revoked");
  });

  it("is not accepted into an organization", async () => {
    const token = digest();
    const { invitee } = await t.admin(async (client) => {
      const scene = await plantOrgScene(client);
      const made = await plantUser(client, "suspended-org-invitee");
      await client.query(
        `INSERT INTO app.organization_invitations (organization_id, email, org_role, token_hash, invited_by, expires_at)
         VALUES ($1, $2, 'member', $3, $4, now() + interval '1 day')`,
        [scene.org, made.email, token, scene.admin],
      );
      await suspend(client, scene.admin);
      return { invitee: made };
    });
    const answer = await t.exec(asUser(invitee.id), "SELECT app.organization_invitation_accept($1, $2, $3)", [
      token,
      requestId(),
      IP,
    ]);
    expect(answer.error?.message).toBe("organization_invitation_accept: revoked");
  });
});
