import { approvalPolicyAnswer, approvalPolicyInput } from "@shoutory/core/approval/policy";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addOrganizationMember,
  addWorkspaceMember,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

// The approval policy routes: who may read, save and turn off the policy, what another workspace's id answers, and that
// the override toggle needs a fresh step-up and leaves nothing behind when it is refused.
type User = { id: string; cookie: string };
let fx: Fixture;
let orgId: string;
let ws: string;
const users: Record<string, User> = {};
const user = (name: string): User => {
  const found = users[name];
  if (!found) throw new Error(`no user ${name}`);
  return found;
};

const SEATS = ["owner", "admin", "editor", "approver", "viewer"] as const;
const MAY_MANAGE: Record<(typeof SEATS)[number], boolean> = {
  owner: true,
  admin: true,
  editor: false,
  approver: false,
  viewer: false,
};

const policyPath = (workspace: string) => `/api/v1/workspaces/${workspace}/approval-policy`;
const send = (who: User, method: string, path: string, body?: unknown) =>
  fx.request(path, {
    method,
    headers: { cookie: who.cookie },
    ...(body === undefined ? {} : { body }),
  });
const policyBody = (override = false, approver = user("approver").id) => ({
  expected_version: null,
  allow_owner_override: override,
  deletes_need_approval: true,
  covered_origins: null,
  steps: [{ kind: "members", min_approvals: 1, approver_ids: [approver] }],
});
const errorOf = async (answer: Response) =>
  ((await answer.json()) as { error?: { code: string } }).error?.code;
const policyRows = (workspace: string) =>
  fx.admin(
    async (client) =>
      (
        await client.query("SELECT id, version FROM app.approval_policies WHERE workspace_id = $1", [
          workspace,
        ])
      ).rows,
  );
const auditRows = (workspace: string) =>
  fx.admin(async (client) =>
    (
      await client.query(
        "SELECT action FROM app.audit_logs WHERE workspace_id = $1 AND action LIKE 'approval.%' ORDER BY at, id",
        [workspace],
      )
    ).rows.map((row) => row.action as string),
  );

const auditMetadata = (workspace: string) =>
  fx.admin(async (client) =>
    (
      await client.query(
        "SELECT metadata FROM app.audit_logs WHERE workspace_id = $1 AND action LIKE 'approval.%' ORDER BY at, id",
        [workspace],
      )
    ).rows.map((row) => row.metadata as unknown),
  );

// Posts that wait for approval, planted by SQL: the count the turn-off answer shows comes from the server.
async function plantWaitingPosts(workspace: string, count: number): Promise<void> {
  await fx.admin(async (client) => {
    const channel = await client.query(
      `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name, connection_state)
       VALUES ($1, 'approval-floor', 'profile', $2, $2, 'connected') RETURNING id`,
      [workspace, crypto.randomUUID()],
    );
    for (let n = 0; n < count; n++) {
      const post = await client.query(
        "INSERT INTO app.posts (workspace_id, author_kind, author_id) VALUES ($1, 'user', $2) RETURNING id",
        [workspace, user("editor").id],
      );
      await client.query(
        "INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state) VALUES ($1, $2, $3, 'needs_approval')",
        [workspace, post.rows[0].id, channel.rows[0].id],
      );
    }
  });
}

beforeAll(async () => {
  fx = await startFixture();
  const founder = await signedUser(fx, "approval-org");
  orgId = await seedOrganization(fx, founder.id);
  for (const seat of SEATS) users[seat] = await signedUser(fx, `approval-${seat}`);
  users.member = await signedUser(fx, "approval-org-member");
  users.foreign = await signedUser(fx, "approval-foreign");
  await seedOrganization(fx, user("foreign").id);
  users.stranger = await signedUser(fx, "approval-stranger");
}, 60_000);
afterAll(() => fx.close());

// Each test gets its own workspace, with every seat filled, so a left-over policy or audit row never decides another
// test. Every session starts with a fresh step-up.
async function freshWorkspace(): Promise<void> {
  ws = await seedWorkspace(fx, orgId);
  for (const seat of SEATS) await addWorkspaceMember(fx, ws, user(seat).id, seat);
  await setStepUp(false);
}
const setStepUp = (stale: boolean) =>
  fx.admin((client) =>
    client.query(
      "UPDATE app.session_step_ups SET at = clock_timestamp() - ($1::boolean::int * interval '11 minutes')",
      [stale],
    ),
  );

describe("who may use the approval policy routes (settings.manage)", () => {
  it.each(SEATS)("%s: GET and PUT answer by the seat, and a refusal writes nothing", async (seat) => {
    await freshWorkspace();
    const who = user(seat);
    const read = await send(who, "GET", policyPath(ws));
    const saved = await send(who, "PUT", policyPath(ws), policyBody());
    expect([read.status, saved.status]).toEqual(MAY_MANAGE[seat] ? [200, 200] : [403, 403]);
    if (!MAY_MANAGE[seat]) {
      expect(await errorOf(read)).toBe("forbidden");
      expect(await errorOf(saved)).toBe("forbidden");
    } else {
      const answer = approvalPolicyAnswer.parse(((await saved.json()) as { data: unknown }).data);
      expect(answer.policy?.version).toBe(1);
    }
    expect(await policyRows(ws)).toHaveLength(MAY_MANAGE[seat] ? 1 : 0);
    expect(await auditRows(ws)).toHaveLength(MAY_MANAGE[seat] ? 1 : 0);
  });

  it.each(SEATS)(
    "%s: turning the policy off answers by the seat and a refusal leaves it active",
    async (seat) => {
      await freshWorkspace();
      expect((await send(user("owner"), "PUT", policyPath(ws), policyBody())).status).toBe(200);
      const off = await send(user(seat), "POST", `${policyPath(ws)}/deactivate`, {
        expected_version: 1,
        confirm: true,
      });
      expect(off.status).toBe(MAY_MANAGE[seat] ? 200 : 403);
      const active = await fx.admin(
        async (client) =>
          (await client.query("SELECT active FROM app.approval_policies WHERE workspace_id = $1", [ws])).rows,
      );
      expect(active).toEqual([{ active: !MAY_MANAGE[seat] }]);
    },
  );
});

describe("what the approval policy routes answer to outsiders and to bad input", () => {
  it("an organization member with no workspace seat, a user of another organization and a missing workspace all answer 404", async () => {
    await freshWorkspace();
    const member = user("member");
    await addOrganizationMember(fx, orgId, member.id, "member");
    const foreign = user("foreign");
    const missing = crypto.randomUUID();
    for (const [who, workspace] of [
      [member, ws],
      [foreign, ws],
      [user("owner"), missing],
    ] as const) {
      const answers = [
        await send(who, "GET", policyPath(workspace)),
        await send(who, "PUT", policyPath(workspace), policyBody()),
        await send(who, "POST", `${policyPath(workspace)}/deactivate`, {
          expected_version: 1,
          confirm: true,
        }),
      ];
      expect(answers.map((answer) => answer.status)).toEqual([404, 404, 404]);
      expect(await errorOf(answers[0] as Response)).toBe("not_found");
    }
    expect(await policyRows(ws)).toEqual([]);
  });
});

describe("what the approval policy routes answer to bad input", () => {
  it.each(["stranger", "viewer"])(
    "a policy cannot name %s as an approver: 400 validation_failed and nothing is written",
    async (name) => {
      await freshWorkspace();
      const refused = await send(user("owner"), "PUT", policyPath(ws), policyBody(false, user(name).id));
      expect([refused.status, await errorOf(refused)]).toEqual([400, "validation_failed"]);
      expect(await policyRows(ws)).toEqual([]);
      expect(await auditRows(ws)).toEqual([]);
    },
  );

  it("a workspace id in the body is refused as an unknown key", async () => {
    await freshWorkspace();
    const refused = await send(user("owner"), "PUT", policyPath(ws), {
      ...policyBody(),
      workspace_id: crypto.randomUUID(),
    });
    expect([refused.status, await errorOf(refused)]).toEqual([400, "validation_failed"]);
    expect(await policyRows(ws)).toEqual([]);
  });
});

describe("the override toggle needs a fresh step-up", () => {
  it.each([
    ["a first save with the override on", true],
    ["a first save with it off", false],
  ])("%s: without a fresh step-up the answer follows the toggle", async (_title, override) => {
    await freshWorkspace();
    await setStepUp(true);
    const answer = await send(user("admin"), "PUT", policyPath(ws), policyBody(override));
    if (override) {
      expect([answer.status, await errorOf(answer)]).toEqual([403, "step_up_required"]);
      expect(await policyRows(ws)).toEqual([]);
      expect(await auditRows(ws)).toEqual([]);
    } else {
      expect(answer.status).toBe(200);
      expect(await policyRows(ws)).toHaveLength(1);
    }
  });

  it("turning the override on later without a fresh step-up is refused and the stored policy and audit trail are unchanged", async () => {
    await freshWorkspace();
    expect((await send(user("admin"), "PUT", policyPath(ws), policyBody(false))).status).toBe(200);
    const before = await auditRows(ws);
    await setStepUp(true);
    const refused = await send(user("admin"), "PUT", policyPath(ws), {
      ...policyBody(true),
      expected_version: 1,
    });
    expect([refused.status, await errorOf(refused)]).toEqual([403, "step_up_required"]);
    expect(await policyRows(ws)).toEqual([{ id: expect.any(String), version: 1 }]);
    expect(
      await fx.admin(
        async (client) =>
          (
            await client.query(
              "SELECT allow_owner_override FROM app.approval_policies WHERE workspace_id = $1",
              [ws],
            )
          ).rows,
      ),
    ).toEqual([{ allow_owner_override: false }]);
    expect(await auditRows(ws)).toEqual(before);
  });

  it("with a fresh step-up the toggle saves and writes exactly one owner_override_changed row", async () => {
    await freshWorkspace();
    const saved = await send(user("admin"), "PUT", policyPath(ws), policyBody(true));
    expect(saved.status).toBe(200);
    expect(await policyRows(ws)).toHaveLength(1);
    expect(await auditRows(ws)).toEqual(["approval.owner_override_changed"]);
  });
});

describe("the audit row of each write", () => {
  it("a save that leaves the override alone writes one policy_saved row, then one policy_deactivated row, with no member in the metadata", async () => {
    await freshWorkspace();
    const first = await send(user("owner"), "PUT", policyPath(ws), policyBody());
    expect(first.status).toBe(200);
    const edited = await send(user("owner"), "PUT", policyPath(ws), { ...policyBody(), expected_version: 1 });
    expect(edited.status).toBe(200);
    const off = await send(user("owner"), "POST", `${policyPath(ws)}/deactivate`, {
      expected_version: 2,
      confirm: true,
    });
    expect(off.status).toBe(200);
    expect(await auditRows(ws)).toEqual([
      "approval.policy_saved",
      "approval.policy_saved",
      "approval.policy_deactivated",
    ]);
    const metadata = await auditMetadata(ws);
    expect(metadata).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }]);
    const text = JSON.stringify(metadata);
    expect(text).not.toContain(user("approver").id);
    expect(text).not.toContain("@");
  });

  it("turning the override off later writes one owner_override_changed row; a save that keeps it on writes policy_saved", async () => {
    await freshWorkspace();
    await send(user("owner"), "PUT", policyPath(ws), policyBody(true));
    await send(user("owner"), "PUT", policyPath(ws), { ...policyBody(true), expected_version: 1 });
    await send(user("owner"), "PUT", policyPath(ws), { ...policyBody(false), expected_version: 2 });
    expect(await auditRows(ws)).toEqual([
      "approval.owner_override_changed",
      "approval.policy_saved",
      "approval.owner_override_changed",
    ]);
  });
});

const saveBody = (changes: Record<string, unknown>) => ({ ...policyBody(), ...changes });

describe("what saving answers to bad input", () => {
  it("a body the schema refuses answers 400 validation_failed and writes nothing", async () => {
    await freshWorkspace();
    const refused = await send(user("owner"), "PUT", policyPath(ws), saveBody({ covered_origins: [] }));
    expect([refused.status, await errorOf(refused)]).toEqual([400, "validation_failed"]);
    expect(await policyRows(ws)).toEqual([]);
  });

  it("a null origin set is stored as null, which covers every origin; a named set is stored sorted", async () => {
    await freshWorkspace();
    const saved = await send(user("owner"), "PUT", policyPath(ws), saveBody({}));
    const body = (await saved.json()) as { data: { policy: { covered_origins: unknown } } };
    expect(body.data.policy.covered_origins).toBeNull();
    const narrowed = await send(
      user("owner"),
      "PUT",
      policyPath(ws),
      saveBody({ expected_version: 1, covered_origins: ["ui", "csv"] }),
    );
    expect(((await narrowed.json()) as typeof body).data.policy.covered_origins).toEqual(["csv", "ui"]);
  });
});

describe("what saving and turning off answer to a changed policy", () => {
  it("a stale expected_version answers 409 on PUT and on deactivate, and changes nothing", async () => {
    await freshWorkspace();
    await send(user("owner"), "PUT", policyPath(ws), saveBody({}));
    const stalePut = await send(user("owner"), "PUT", policyPath(ws), saveBody({ expected_version: 7 }));
    const staleOff = await send(user("owner"), "POST", `${policyPath(ws)}/deactivate`, {
      expected_version: 7,
      confirm: true,
    });
    expect([stalePut.status, await errorOf(stalePut)]).toEqual([409, "conflict"]);
    expect([staleOff.status, await errorOf(staleOff)]).toEqual([409, "conflict"]);
    expect(await policyRows(ws)).toEqual([{ id: expect.any(String), version: 1 }]);
    expect(await auditRows(ws)).toEqual(["approval.policy_saved"]);
  });

  it("two concurrent first saves leave one policy: one answers 200 and the other 409, never a 5xx", async () => {
    await freshWorkspace();
    const answers = await Promise.all([
      send(user("owner"), "PUT", policyPath(ws), saveBody({})),
      send(user("admin"), "PUT", policyPath(ws), saveBody({})),
    ]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
    expect(await policyRows(ws)).toHaveLength(1);
    expect(await auditRows(ws)).toHaveLength(1);
  });

  it("turning off answers the waiting count first and changes nothing, then turns off on confirm", async () => {
    await freshWorkspace();
    await send(user("owner"), "PUT", policyPath(ws), saveBody({}));
    await plantWaitingPosts(ws, 3);
    const off = (confirm: boolean) =>
      send(user("owner"), "POST", `${policyPath(ws)}/deactivate`, { expected_version: 1, confirm });
    const asked = await off(false);
    expect(((await asked.json()) as { data: unknown }).data).toEqual({ waiting: 3, deactivated: false });
    expect(await auditRows(ws)).toEqual(["approval.policy_saved"]);
    const done = await off(true);
    expect(((await done.json()) as { data: unknown }).data).toEqual({ waiting: 3, deactivated: true });
    const read = await send(user("owner"), "GET", policyPath(ws));
    expect(((await read.json()) as { data: unknown }).data).toEqual({
      policy: null,
      approval_required: false,
    });
  });
});

describe("a step that names a custom role", () => {
  const makeRole = async (permissions: string[]): Promise<string> => {
    const made = await send(user("owner"), "POST", `/api/v1/workspaces/${ws}/roles`, {
      name: `Step role ${crypto.randomUUID().slice(0, 8)}`,
      permissions,
    });
    expect(made.status).toBe(201);
    const { id } = ((await made.json()) as { data: { id: string } }).data;
    const listed = (await (await send(user("owner"), "GET", `/api/v1/workspaces/${ws}/roles`)).json()) as {
      data: { id: string; key: string }[];
    };
    const key = listed.data.find((role) => role.id === id)?.key ?? "";
    expect(key).toMatch(/^custom_[0-9a-f]{25}$/);
    return key;
  };
  const roleStep = (key: string) => saveBody({ steps: [{ kind: "role", min_approvals: 1, role_key: key }] });

  it("an eligible custom role is saved and read back by its key", async () => {
    await freshWorkspace();
    const key = await makeRole(["posts.view", "posts.edit"]);
    const saved = await send(user("owner"), "PUT", policyPath(ws), roleStep(key));
    expect(saved.status, await saved.clone().text()).toBe(200);
    const read = (await (await send(user("owner"), "GET", policyPath(ws))).json()) as {
      data: { policy: { steps: { kind: string; role_key: string | null }[] } };
    };
    expect(read.data.policy.steps).toMatchObject([{ kind: "role", role_key: key }]);
  });

  it("a custom role that cannot decide is refused and nothing is saved", async () => {
    await freshWorkspace();
    const key = await makeRole(["posts.view"]);
    const refused = await send(user("owner"), "PUT", policyPath(ws), roleStep(key));
    expect(refused.status).toBe(400);
    expect(await policyRows(ws)).toEqual([]);
  });
});

const addContact = (workspace: string, label: string) =>
  fx.admin(
    async (client) =>
      (
        await client.query(
          `INSERT INTO app.portal_contacts (workspace_id, email, display_name, locale)
             VALUES ($1, $2, 'client-reviewer', 'en') RETURNING id`,
          [workspace, `${label}@client.example`],
        )
      ).rows[0].id as string,
  );
const portalBody = (contacts: string[]) => ({
  ...policyBody(),
  steps: [
    { kind: "members", min_approvals: 1, approver_ids: [user("approver").id] },
    { kind: "portal", min_approvals: 1, contact_ids: contacts },
  ],
});
const stepRows = (workspace: string) =>
  fx.admin(
    async (client) =>
      (
        await client.query(
          `SELECT s.step_no, s.kind, c.portal_contact_id FROM app.approval_policy_steps AS s
             LEFT JOIN app.approval_step_portal_contacts AS c ON c.workspace_id = s.workspace_id AND c.step_id = s.id
             WHERE s.workspace_id = $1 ORDER BY s.step_no`,
          [workspace],
        )
      ).rows,
  );

describe("a step that names client contacts", () => {
  it("a portal step is saved and read back with its contacts, and a second save keeps the contacts it names", async () => {
    await freshWorkspace();
    const first = await addContact(ws, "portal-roundtrip-1");
    const second = await addContact(ws, "portal-roundtrip-2");
    const saved = await send(user("owner"), "PUT", policyPath(ws), portalBody([first, second]));
    expect(saved.status).toBe(200);
    const answer = approvalPolicyAnswer.parse(((await saved.json()) as { data: unknown }).data);
    expect(answer.policy?.steps.map((step) => [step.step_no, step.kind])).toEqual([
      [1, "members"],
      [2, "portal"],
    ]);
    expect([...(answer.policy?.steps[1]?.contact_ids ?? [])].sort()).toEqual([first, second].sort());
    expect(answer.policy?.steps[0]?.contact_ids).toEqual([]);
    const again = await send(user("owner"), "PUT", policyPath(ws), {
      ...portalBody([second]),
      expected_version: 1,
    });
    expect(again.status).toBe(200);
    expect((await stepRows(ws)).filter((row) => row.step_no === 2)).toEqual([
      { step_no: 2, kind: "portal", portal_contact_id: second },
    ]);
  });
});

describe("a client step that is refused", () => {
  // The body is valid for the schema, so the refusal below is the database's: the definer answers 22023 for a contact
  // that is not an active contact of this workspace, and the route maps it to 400 validation_failed.
  it.each([
    ["a contact id of another workspace", "foreign"],
    ["a contact of this workspace that is no longer active", "disabled"],
  ])("%s is refused by the database and nothing is saved", async (_title, which) => {
    await freshWorkspace();
    const own = await addContact(ws, `portal-own-${which}`);
    const other = which === "foreign" ? await seedWorkspace(fx, orgId) : ws;
    const named = await addContact(other, `portal-${which}-1`);
    if (which === "disabled") {
      await fx.admin((client) =>
        client.query("UPDATE app.portal_contacts SET status = 'disabled' WHERE id = $1", [named]),
      );
    }
    const body = portalBody([own, named]);
    expect(approvalPolicyInput.safeParse(body).success).toBe(true);
    const refused = await send(user("owner"), "PUT", policyPath(ws), body);
    expect([refused.status, await errorOf(refused)]).toEqual([400, "validation_failed"]);
    expect(await policyRows(ws)).toEqual([]);
    expect(await stepRows(ws)).toEqual([]);
  });
});

describe("a client step needs the right to manage clients", () => {
  it("a custom role that manages settings but not clients cannot bind a client, and a members-only policy is still saved", async () => {
    await freshWorkspace();
    const made = await send(user("owner"), "POST", `/api/v1/workspaces/${ws}/roles`, {
      name: `Settings only ${crypto.randomUUID().slice(0, 8)}`,
      permissions: ["posts.view", "settings.manage"],
    });
    expect(made.status).toBe(201);
    const { id } = ((await made.json()) as { data: { id: string } }).data;
    await fx.admin((client) =>
      client.query("INSERT INTO app.workspace_members (workspace_id, user_id, role_id) VALUES ($1, $2, $3)", [
        ws,
        user("member").id,
        id,
      ]),
    );
    const contact = await addContact(ws, "portal-settings-only");
    const refused = await send(user("member"), "PUT", policyPath(ws), portalBody([contact]));
    expect([refused.status, await errorOf(refused)]).toEqual([403, "forbidden"]);
    expect(await policyRows(ws)).toEqual([]);
    const members = await send(user("member"), "PUT", policyPath(ws), policyBody());
    expect(members.status).toBe(200);
  });

  it.each(["editor", "approver", "viewer"])(
    "%s cannot save a portal step: 403 and no step or contact row is written",
    async (seat) => {
      await freshWorkspace();
      const contact = await addContact(ws, `portal-denied-${seat}`);
      const refused = await send(user(seat), "PUT", policyPath(ws), portalBody([contact]));
      expect([refused.status, await errorOf(refused)]).toEqual([403, "forbidden"]);
      expect(await policyRows(ws)).toEqual([]);
      expect(await stepRows(ws)).toEqual([]);
    },
  );
});
