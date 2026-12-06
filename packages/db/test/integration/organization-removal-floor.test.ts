import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { approvalDb, IP, requestId } from "../support/approval-db.js";
import { plantChannel, plantPolicy, plantPost, plantRequest } from "../support/approval-seed.js";
import { plantUser } from "../support/custom-roles-seed.js";
import { asUser } from "../support/members-seed.js";

const t = approvalDb();

const REMOVE = "SELECT app.organization_member_remove($1, $2, $3, $4)";

interface Org {
  org: string;
  owner: string;
  owner2: string;
  admin: string;
  member: string;
  workspaces: string[];
  other: string;
}

// An organization with two Owners, an Admin and a plain member who also belongs to both of its workspaces, plus a
// workspace of another organization the member belongs to as well.
async function organization(): Promise<Org> {
  return t.admin(async (client) => {
    const slug = `org-removal-${randomUUID().slice(0, 8)}`;
    const org = (
      await client.query(
        "INSERT INTO app.organizations (name, slug, type) VALUES ($1, $1, 'team') RETURNING id",
        [slug],
      )
    ).rows[0].id as string;
    const owner = await plantUser(client, "org-owner");
    const owner2 = await plantUser(client, "org-owner2");
    const admin = await plantUser(client, "org-admin");
    const member = await plantUser(client, "org-member");
    for (const [user, role] of [
      [owner.id, "owner"],
      [owner2.id, "owner"],
      [admin.id, "admin"],
      [member.id, "member"],
    ] as const) {
      await client.query(
        "INSERT INTO app.organization_members (organization_id, user_id, org_role) VALUES ($1, $2, $3)",
        [org, user, role],
      );
    }
    const make = async (organizationId: string, name: string) =>
      (
        await client.query(
          "INSERT INTO app.workspaces (organization_id, name, slug) VALUES ($1, $2, $2) RETURNING id",
          [organizationId, `${name}-${randomUUID().slice(0, 8)}`],
        )
      ).rows[0].id as string;
    const other = await make(
      (
        await client.query(
          "INSERT INTO app.organizations (name, slug, type) VALUES ($1, $1, 'team') RETURNING id",
          [`other-${slug}`],
        )
      ).rows[0].id,
      "other",
    );
    const workspaces = [await make(org, "first"), await make(org, "second")];
    for (const ws of [...workspaces, other]) {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
         VALUES ($1, $2, (SELECT id FROM app.roles WHERE workspace_id IS NULL AND key = 'owner')),
                ($1, $3, (SELECT id FROM app.roles WHERE workspace_id IS NULL AND key = 'editor'))`,
        [ws, owner.id, member.id],
      );
      await client.query("COMMIT");
    }
    return { org, owner: owner.id, owner2: owner2.id, admin: admin.id, member: member.id, workspaces, other };
  });
}

const remove = (who: string, o: Org, target: string) =>
  t.exec(asUser(who), REMOVE, [o.org, target, requestId(), IP]);

describe("removing a member from an organization", () => {
  it("ends the user's reach in every workspace of that organization and nowhere else", async () => {
    const o = await organization();
    const answer = await remove(o.admin, o, o.member);
    expect(answer.error).toBeUndefined();
    const left = await t.rows(
      "SELECT workspace_id FROM app.workspace_members WHERE user_id = $1 ORDER BY workspace_id",
      [o.member],
    );
    expect(left.map((row) => row.workspace_id)).toEqual([o.other]);
    const row = await t.rows(
      "SELECT 1 FROM app.organization_members WHERE organization_id = $1 AND user_id = $2",
      [o.org, o.member],
    );
    expect(row.length).toBe(0);
  });

  it("queues one session revocation for the user in the same transaction, and queues none for a refusal", async () => {
    const o = await organization();
    const revoked = () =>
      t.rows(
        "SELECT payload FROM app.outbox WHERE type = 'auth.sessions_revoke' AND payload ->> 'user_id' = $1",
        [o.member],
      );
    expect((await remove(o.member, o, o.owner)).error).toBeDefined();
    expect(await revoked()).toEqual([]);
    expect((await remove(o.owner, o, o.member)).error).toBeUndefined();
    expect((await revoked()).length).toBe(1);
  });
});

const auditOf = (workspace: string, user: string) =>
  t.rows(
    `SELECT action, metadata FROM app.audit_logs
     WHERE workspace_id = $1 AND resource_kind = 'member' AND resource_id = $2 ORDER BY at, id`,
    [workspace, user],
  );

describe("what a removal from an organization leaves behind", () => {
  it("appends one member.removed row in each workspace the person was in, and none in any other", async () => {
    const o = await organization();
    expect((await remove(o.admin, o, o.member)).error).toBeUndefined();
    for (const ws of o.workspaces) {
      expect(await auditOf(ws, o.member)).toEqual([
        { action: "member.removed", metadata: { role: "editor" } },
      ]);
    }
    expect(await auditOf(o.other, o.member)).toEqual([]);
  });

  it("a person who leaves leaves a member.left row in each workspace instead", async () => {
    const o = await organization();
    expect((await remove(o.member, o, o.member)).error).toBeUndefined();
    for (const ws of o.workspaces) {
      expect(await auditOf(ws, o.member)).toEqual([{ action: "member.left", metadata: { role: "editor" } }]);
    }
  });

  it("an Owner who leaves while another Owner stays goes, and the organization keeps its Owner", async () => {
    const o = await organization();
    expect((await remove(o.owner2, o, o.owner2)).error).toBeUndefined();
    const owners = await t.rows(
      "SELECT user_id FROM app.organization_members WHERE organization_id = $1 AND org_role = 'owner'",
      [o.org],
    );
    expect(owners.map((row) => row.user_id)).toEqual([o.owner]);
  });
});

describe("what else a removal from an organization settles", () => {
  it("removes the person from an archived workspace of the organization as well", async () => {
    const o = await organization();
    await t.admin((client) =>
      client.query("UPDATE app.workspaces SET archived_at = now() WHERE id = $1", [o.workspaces[1]]),
    );
    expect((await remove(o.owner, o, o.member)).error).toBeUndefined();
    const left = await t.rows("SELECT workspace_id FROM app.workspace_members WHERE user_id = $1", [
      o.member,
    ]);
    expect(left.map((row) => row.workspace_id)).toEqual([o.other]);
  });

  it("ends an open request whose only decider was the removed person, with no eligible approver", async () => {
    const o = await organization();
    const request = await t.admin(async (client) => {
      const ws = o.workspaces[0] as string;
      const { policy, plan } = await plantPolicy(client, ws, {
        steps: [{ step_no: 1, kind: "members", min_approvals: 1, approvers: [o.member] }],
      });
      await plantChannel(client, ws);
      return plantRequest(client, ws, { planted: await plantPost(client, ws), policy, plan });
    });
    const stateOf = async () =>
      (await t.rows("SELECT state FROM app.approval_requests WHERE id = $1", [request]))[0]?.state;
    expect(await stateOf()).toBe("open");
    expect((await remove(o.owner, o, o.member)).error).toBeUndefined();
    expect(await stateOf()).toBe("no_eligible_approver");
  });

  it("is refused for an organization with more workspaces than one may hold, and removes nothing", async () => {
    const o = await organization();
    await t.admin((client) =>
      client.query(
        `INSERT INTO app.workspaces (organization_id, name, slug)
         SELECT $1, 'bulk-' || n, 'bulk-' || n || '-' || $2 FROM generate_series(1, 100) AS n`,
        [o.org, o.org.slice(0, 8)],
      ),
    );
    const answer = await remove(o.owner, o, o.member);
    expect({ code: answer.error?.code, message: answer.error?.message }).toEqual({
      code: "53400",
      message: "organization_member_remove: workspace_cap",
    });
    const kept = await t.rows("SELECT count(*)::int AS n FROM app.workspace_members WHERE user_id = $1", [
      o.member,
    ]);
    expect(kept[0]?.n).toBe(3);
  });
});

describe("refused removals from an organization", () => {
  const NAME = "organization_member_remove";
  it.each([
    ["the last Owner leaves", true, "owner2", "owner2", "SH409", `${NAME}: last_owner`],
    ["an Admin removes an Owner", false, "admin", "owner", "SH403", `${NAME}: the Owner is not removed here`],
    [
      "an Admin removes the other Owner too",
      false,
      "admin",
      "owner2",
      "SH403",
      `${NAME}: the Owner is not removed here`,
    ],
    ["a plain member removes the Admin", false, "member", "admin", "42501", `${NAME}: refused`],
    [
      "an Owner removes an Owner who owns a workspace",
      false,
      "owner2",
      "owner",
      "SH409",
      `${NAME}: workspace_owner`,
    ],
  ] as const)("%s and is refused", async (_title, soleOwner, caller, target, code, message) => {
    const o = await organization();
    if (soleOwner) {
      await t.admin((client) =>
        client.query("DELETE FROM app.organization_members WHERE organization_id = $1 AND user_id = $2", [
          o.org,
          o.owner,
        ]),
      );
    }
    const answer = await remove(o[caller], o, o[target]);
    expect({ code: answer.error?.code, message: answer.error?.message }).toEqual({ code, message });
    const kept = await t.rows(
      "SELECT count(*)::int AS n FROM app.organization_members WHERE organization_id = $1",
      [o.org],
    );
    expect(kept[0]?.n).toBe(soleOwner ? 3 : 4);
  });

  it("an outsider of the organization removing anyone is refused with the answer for an absent organization", async () => {
    const o = await organization();
    const outsider = await t.admin((client) => plantUser(client, "outsider"));
    const answer = await remove(outsider.id, o, o.member);
    const absent = await remove(o.owner, { ...o, org: crypto.randomUUID() }, o.member);
    expect({ code: answer.error?.code, message: answer.error?.message }).toEqual({
      code: "42501",
      message: "organization_member_remove: refused",
    });
    expect(absent.error).toMatchObject({ code: "42501", message: "organization_member_remove: refused" });
  });
});
