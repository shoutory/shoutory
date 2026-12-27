import { describe, expect, it } from "vitest";
import { approvalDb, FACTS, IP, requestId } from "../support/approval-db.js";
import {
  freshWorkspace,
  plantChannel,
  plantPolicy,
  plantPost,
  plantRequest,
  seat,
} from "../support/approval-seed.js";
import {
  digest,
  type PlantedRole,
  plantHolderOf,
  plantInvitationFor,
  plantRole,
  plantUser,
} from "../support/custom-roles-seed.js";
import { asUser, U } from "../support/members-seed.js";

const t = approvalDb();

// Holding approval.decide or posts.edit makes a role eligible to decide a step; nothing else does, and a viewer never.
const ROLES: [string, string[], boolean][] = [
  ["approval.decide", ["posts.view", "approval.decide"], true],
  ["posts.edit", ["posts.view", "posts.edit"], true],
  ["library.view only", ["posts.view", "library.view"], false],
  ["channels.manage", ["posts.view", "channels.view", "channels.manage"], false],
];

interface Home {
  ws: string;
  role: PlantedRole;
  holder: string;
  request: string;
  plan: unknown[];
}

// One open request whose only step names a custom role, and the one member who holds that role.
async function open(codes: string[]): Promise<Home> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const holder = await plantHolderOf(client, ws, codes, "reviewer");
    const { policy, plan } = await plantPolicy(client, ws, {
      steps: [{ step_no: 1, kind: "role", min_approvals: 1, role_key: holder.role.key }],
    });
    await plantChannel(client, ws);
    const planted = await plantPost(client, ws);
    const request = await plantRequest(client, ws, { planted, policy, plan });
    return { ws, role: holder.role, holder: holder.id, request, plan };
  });
}

const CANDIDATES = "SELECT app.approval_step_candidates($1, $2::jsonb) AS people";
const MAY = "SELECT app.approval_may_decide($1, $2, $3) AS may";
const VIEW = "SELECT app.approval_request_view($1, $2) AS view";
const COUNT = "SELECT app.approval_decidable_count($1) AS n";
const DECIDE = "SELECT * FROM app.decide_approval_step($1, $2, $3, $4, $5::jsonb, $6, $7)";

describe("approver eligibility: one answer from the candidates, the reads, the count and the decision", () => {
  it.each(ROLES)("a role holding %s is eligible: %s", async (_title, codes, eligible) => {
    const h = await open(codes);
    const step = h.plan[0];
    const candidates = (await t.rows(CANDIDATES, [h.ws, JSON.stringify(step)]))[0]?.people as string[];
    const may = (await t.rows(MAY, [h.ws, h.request, h.holder]))[0]?.may;
    const asHolder = seat(h.holder, h.ws);
    const view = (await t.exec(asHolder, VIEW, [h.ws, h.request])).rows[0]?.view as { can_decide: boolean };
    const count = (await t.exec(asHolder, COUNT, [h.ws])).rows[0]?.n;
    const decided = await t.exec(asHolder, DECIDE, [
      h.ws,
      h.request,
      "approve",
      null,
      FACTS,
      requestId(),
      IP,
    ]);
    expect({
      candidate: candidates.includes(h.holder),
      may,
      view: view.can_decide,
      counted: Number(count) > 0,
      decided: decided.error === undefined,
    }).toEqual({ candidate: eligible, may: eligible, view: eligible, counted: eligible, decided: eligible });
  });
});

const edit = (who: string, h: Home, codes: string[]) =>
  t.exec(seat(who, h.ws), "SELECT app.role_update($1, $2, $3, $4::text[], $5, $6)", [
    h.ws,
    h.role.id,
    "edited reviewer",
    codes,
    requestId(),
    IP,
  ]);
const archive = (who: string, h: Home) =>
  t.exec(seat(who, h.ws), "SELECT app.role_archive($1, $2, $3, $4)", [h.ws, h.role.id, requestId(), IP]);
const refusal = (answer: { error?: { code?: string; message?: string } | undefined }) => ({
  code: answer.error?.code,
  message: answer.error?.message,
});

describe("editing a role a step names", () => {
  it("cannot be edited to a list that makes it ineligible while the policy names it", async () => {
    const h = await open(["posts.view", "approval.decide"]);
    expect(refusal(await edit(U.owner, h, ["posts.view", "library.view"]))).toEqual({
      code: "SH409",
      message: "role_update: role_in_use",
    });
    expect((await edit(U.owner, h, ["posts.view", "posts.edit"])).error).toBeUndefined();
  });

  it("is edited freely once nothing names it", async () => {
    const h = await t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      const holder = await plantHolderOf(client, ws, ["posts.view", "approval.decide"], "free");
      return { ws, role: holder.role, holder: holder.id, request: "", plan: [] } satisfies Home;
    });
    expect((await edit(U.owner, h, ["posts.view", "library.view"])).error).toBeUndefined();
  });
});

describe("archiving a role", () => {
  it("cannot be archived while a member holds it, a pending invitation names it, a policy step names it or an open request's plan does", async () => {
    const named = await open(["posts.view", "approval.decide"]);
    await t.admin((client) =>
      client.query("DELETE FROM app.workspace_members WHERE workspace_id = $1 AND user_id = $2", [
        named.ws,
        named.holder,
      ]),
    );
    // No member and no invitation now: the policy step and the open request still name it.
    expect(refusal(await archive(U.owner, named))).toEqual({
      code: "SH409",
      message: "role_archive: role_in_use",
    });
    await t.admin(async (client) => {
      await client.query("UPDATE app.approval_requests SET state = 'withdrawn' WHERE workspace_id = $1", [
        named.ws,
      ]);
      await client.query("DELETE FROM app.approval_policy_steps WHERE workspace_id = $1", [named.ws]);
    });
    expect((await archive(U.owner, named)).error).toBeUndefined();
  });
});

describe("a role in use or archived", () => {
  it.each([
    ["a member holds it", false],
    ["a pending invitation names it", true],
  ])("is not archived while %s", async (_title, byInvitation) => {
    const h = await t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      const holder = await plantHolderOf(client, ws, ["posts.view", "library.view"], "held");
      if (byInvitation) {
        await client.query("DELETE FROM app.workspace_members WHERE workspace_id = $1 AND user_id = $2", [
          ws,
          holder.id,
        ]);
        const invitee = await plantUser(client, "pending");
        await plantInvitationFor(client, ws, holder.role, U.admin, invitee.email, digest());
      }
      return { ws, role: holder.role, holder: holder.id, request: "", plan: [] } satisfies Home;
    });
    expect(refusal(await archive(U.owner, h))).toEqual({
      code: "SH409",
      message: "role_archive: role_in_use",
    });
  });

  it("an archived role is neither assigned, invited to, named by a policy nor accepted", async () => {
    const h = await t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      const role = await plantRole(client, ws, ["posts.view", "approval.decide"]);
      await client.query("UPDATE app.roles SET archived_at = now() WHERE id = $1", [role.id]);
      return { ws, role, holder: U.viewer, request: "", plan: [] } satisfies Home;
    });
    const owner = seat(U.owner, h.ws);
    const assigned = await t.exec(owner, "SELECT app.member_role_set($1, $2, $3, $4, $5)", [
      h.ws,
      U.viewer,
      h.role.key,
      requestId(),
      IP,
    ]);
    const invited = await t.exec(
      owner,
      "SELECT app.invitation_create($1, $2, $3, interval '1 day', $4, $5, $6)",
      [h.ws, "archived@example.test", h.role.key, digest(), requestId(), IP],
    );
    const named = await t.exec(
      owner,
      "SELECT * FROM app.save_approval_policy($1, NULL, true, NULL, $2::jsonb)",
      [h.ws, JSON.stringify([{ kind: "role", min_approvals: 1, role_key: h.role.key }])],
    );
    expect([assigned.error?.code, invited.error?.code, named.error?.code]).toEqual([
      "42501",
      "42501",
      "SH422",
    ]);
    expect(named.error?.message).toBe("approval_policy: approver_not_eligible");
  });
});

describe("a policy step may name an eligible custom role of the workspace", () => {
  const SAVE = "SELECT * FROM app.save_approval_policy($1, NULL, true, NULL, $2::jsonb)";
  it.each(ROLES)("a step naming a role holding %s is saved: %s", async (_title, codes, eligible) => {
    const h = await t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      return { ws, role: await plantRole(client, ws, codes) };
    });
    const answer = await t.exec(seat(U.owner, h.ws), SAVE, [
      h.ws,
      JSON.stringify([{ kind: "role", min_approvals: 1, role_key: h.role.key }]),
    ]);
    expect(answer.error?.code).toBe(eligible ? undefined : "SH422");
  });

  it("a custom role of another workspace and an unknown key are refused alike", async () => {
    const h = await t.admin(async (client) => {
      const a = await freshWorkspace(client);
      const b = await freshWorkspace(client);
      return { a, foreign: await plantRole(client, b, ["posts.view", "approval.decide"]) };
    });
    const asOwner = seat(U.owner, h.a);
    const foreign = await t.exec(asOwner, SAVE, [
      h.a,
      JSON.stringify([{ kind: "role", min_approvals: 1, role_key: h.foreign.key }]),
    ]);
    const unknown = await t.exec(asOwner, SAVE, [
      h.a,
      JSON.stringify([{ kind: "role", min_approvals: 1, role_key: "custom_none" }]),
    ]);
    expect([foreign.error?.code, foreign.error?.message]).toEqual([
      unknown.error?.code,
      unknown.error?.message,
    ]);
    expect(foreign.error?.code).toBe("SH422");
  });
});

describe("every assign path rechecks the deciders", () => {
  const stateOf = async (h: Home) =>
    (await t.rows("SELECT state FROM app.approval_requests WHERE id = $1", [h.request]))[0]?.state;

  it("removing the only holder of the role a step names ends the request with no eligible approver", async () => {
    const h = await open(["posts.view", "approval.decide"]);
    const gone = await t.exec(seat(U.admin, h.ws), "SELECT app.member_remove($1, $2, $3, $4)", [
      h.ws,
      h.holder,
      requestId(),
      IP,
    ]);
    expect(gone.error).toBeUndefined();
    expect(await stateOf(h)).toBe("no_eligible_approver");
  });

  it("moving the only holder to a role that cannot decide does the same", async () => {
    const h = await open(["posts.view", "approval.decide"]);
    const low = await t.admin((client) => plantRole(client, h.ws, ["posts.view"]));
    const moved = await t.exec(seat(U.admin, h.ws), "SELECT app.member_role_set($1, $2, $3, $4, $5)", [
      h.ws,
      h.holder,
      low.key,
      requestId(),
      IP,
    ]);
    expect(moved.error).toBeUndefined();
    expect(await stateOf(h)).toBe("no_eligible_approver");
  });

  it("an invitation accepted into the role is a candidate at once", async () => {
    const h = await open(["posts.view", "approval.decide"]);
    const invitee = await t.admin(async (client) => {
      const person = await plantUser(client, "joiner");
      await plantInvitationFor(client, h.ws, h.role, U.owner, person.email, Buffer.alloc(32, 7));
      return person;
    });
    const joined = await t.exec(asUser(invitee.id), "SELECT app.invitation_accept($1, $2, $3)", [
      Buffer.alloc(32, 7),
      requestId(),
      IP,
    ]);
    expect(joined.error).toBeUndefined();
    const candidates = (await t.rows(CANDIDATES, [h.ws, JSON.stringify(h.plan[0])]))[0]?.people as string[];
    expect(candidates).toContain(invitee.id);
  });
});
