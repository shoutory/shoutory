import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { approvalDb, IP, requestId } from "../support/approval-db.js";
import { freshWorkspace, seat } from "../support/approval-seed.js";
import {
  digest,
  type OrgScene,
  plantOrgScene,
  plantRole,
  plantUser,
  VIEWER_CODES,
} from "../support/custom-roles-seed.js";
import { asUser, U } from "../support/members-seed.js";

const t = approvalDb();

// Every definer that changes a role, an organization invitation or an organization member writes one audit row, by the
// request that made it, naming what changed and nothing a reader could use to identify a person beyond its id.
interface Written {
  request: string;
  action: string;
  kind: string;
  metadata: Record<string, unknown>;
}

const make = (request: string, action: string, kind: string, metadata: Record<string, unknown>): Written => ({
  request,
  action,
  kind,
  metadata,
});

async function role(): Promise<{ ws: string; id: string }> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    return { ws, id: (await plantRole(client, ws, VIEWER_CODES)).id };
  });
}

const owner = (ws: string) => seat(U.owner, ws);

async function created(): Promise<Written> {
  const { ws } = await role();
  const request = requestId();
  const done = await t.exec(owner(ws), "SELECT app.role_create($1, $2, $3, $4, $5) AS id", [
    ws,
    `Audit ${randomUUID().slice(0, 8)}`,
    VIEWER_CODES,
    request,
    IP,
  ]);
  expect(done.error).toBeUndefined();
  return make(request, "role.created", "role", { role_id: done.rows[0]?.id });
}

async function updated(): Promise<Written> {
  const { ws, id } = await role();
  const request = requestId();
  const done = await t.exec(owner(ws), "SELECT app.role_update($1, $2, $3, $4, $5, $6)", [
    ws,
    id,
    `Renamed ${randomUUID().slice(0, 8)}`,
    ["posts.view"],
    request,
    IP,
  ]);
  expect(done.error).toBeUndefined();
  const removed = VIEWER_CODES.filter((code) => code !== "posts.view");
  return make(request, "role.updated", "role", { role_id: id, removed: expect.arrayContaining(removed) });
}

async function archived(): Promise<Written> {
  const { ws, id } = await role();
  const request = requestId();
  const done = await t.exec(owner(ws), "SELECT app.role_archive($1, $2, $3, $4)", [ws, id, request, IP]);
  expect(done.error).toBeUndefined();
  return make(request, "role.archived", "role", { role_id: id });
}

const org = (): Promise<OrgScene> => t.admin(plantOrgScene);

async function invite(scene: OrgScene, email: string, token: Buffer, request: string) {
  return t.exec(
    asUser(scene.admin),
    "SELECT app.organization_invitation_create($1, $2, 'member', interval '1 day', $3, $4, $5) AS id",
    [scene.org, email, token, request, IP],
  );
}

async function invitationCreated(): Promise<Written> {
  const scene = await org();
  const request = requestId();
  const made = await invite(scene, `audit-${randomUUID().slice(0, 8)}@example.test`, digest(), request);
  expect(made.error).toBeUndefined();
  return make(request, "organization.invitation_created", "organization_invitation", { role: "member" });
}

async function invitationRevoked(): Promise<Written> {
  const scene = await org();
  const made = await invite(scene, `audit-${randomUUID().slice(0, 8)}@example.test`, digest(), requestId());
  const request = requestId();
  const done = await t.exec(
    asUser(scene.admin),
    "SELECT app.organization_invitation_revoke($1, $2, $3, $4)",
    [scene.org, made.rows[0]?.id, request, IP],
  );
  expect(done.error).toBeUndefined();
  return make(request, "organization.invitation_revoked", "organization_invitation", {});
}

async function invitationAccepted(): Promise<Written> {
  const scene = await org();
  const invitee = await t.admin((client) => plantUser(client, "audit-invitee"));
  const token = digest();
  const made = await invite(scene, invitee.email, token, requestId());
  expect(made.error).toBeUndefined();
  const request = requestId();
  const done = await t.exec(asUser(invitee.id), "SELECT app.organization_invitation_accept($1, $2, $3)", [
    token,
    request,
    IP,
  ]);
  expect(done.error).toBeUndefined();
  return make(request, "organization.invitation_accepted", "organization_invitation", { role: "member" });
}

async function memberRemoved(): Promise<Written> {
  const scene = await org();
  const request = requestId();
  const done = await t.exec(asUser(scene.owner), "SELECT app.organization_member_remove($1, $2, $3, $4)", [
    scene.org,
    scene.member,
    request,
    IP,
  ]);
  expect(done.error).toBeUndefined();
  return make(request, "organization.member_removed", "member", { role: "member" });
}

describe("the audit row of each role and organization definer", () => {
  it.each([
    ["role_create", created],
    ["role_update", updated],
    ["role_archive", archived],
    ["organization_invitation_create", invitationCreated],
    ["organization_invitation_revoke", invitationRevoked],
    ["organization_invitation_accept", invitationAccepted],
    ["organization_member_remove", memberRemoved],
  ])(
    "%s writes one row with its action, its resource and only the metadata keys it names",
    async (_name, run) => {
      const expected = await run();
      const rows = await t.rows(
        `SELECT action, resource_kind, metadata, actor_kind FROM app.audit_logs
       WHERE request_id = $1 AND action = $2`,
        [expected.request, expected.action],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        action: expected.action,
        resource_kind: expected.kind,
        actor_kind: "user",
      });
      expect(Object.keys(rows[0]?.metadata as object).sort()).toEqual(Object.keys(expected.metadata).sort());
      expect(rows[0]?.metadata).toEqual(expected.metadata);
    },
  );
});
