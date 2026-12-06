import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type HeadStore, headStore, isoDay, seedChainDay } from "../support/audit-seed.js";
import { DEVICE_COOKIE, plantPortal } from "../support/portal.js";
import {
  addOrganizationMember,
  addWorkspaceMember,
  seedOrganization,
  seedWorkspace,
  signedUser,
  unique,
} from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

type User = { id: string; cookie: string };
let fx: Fixture;
let store: HeadStore;
let org: string;
let ws: string;
let founder: User;

const TODAY = isoDay(0);
interface Page {
  data: { id: string; workspace_id: string; action: string }[];
  meta: { next_cursor: string | null };
  error: { code: string };
}
const asJson = async (answer: Response) => (await answer.json()) as Page;
const get = (path: string, cookie = "") => fx.request(path, { headers: cookie ? { cookie } : {} });
const put = (path: string, cookie: string, body: unknown) =>
  fx.request(path, { method: "PUT", headers: { cookie }, body });
const staleStepUp = (user: User) =>
  fx.admin((a) =>
    a.query("UPDATE app.session_step_ups SET at = at - interval '11 minutes' WHERE user_id = $1", [user.id]),
  );
const seedRows = (workspace: string, organization: string, rows = 2) =>
  fx.admin((a) => seedChainDay(a, { workspace, organization, day: TODAY, rows }));

beforeAll(async () => {
  store = await headStore();
  fx = await startFixture({ storage: store.storage });
  founder = await signedUser(fx, "audit-access-founder");
  org = await seedOrganization(fx, founder.id);
  ws = await seedWorkspace(fx, org);
  await addWorkspaceMember(fx, ws, founder.id, "owner");
  await seedRows(ws, org);
}, 60_000);
afterAll(async () => {
  await fx.close();
  await store.drop();
});

const LIST = (id: string) => `/api/v1/workspaces/${id}/audit-logs`;
const VERIFY = (id: string, from = isoDay(1), to = isoDay(1)) =>
  `/api/v1/workspaces/${id}/audit-verify?from=${from}&to=${to}`;
const ORG_LOG = (id: string) => `/api/v1/organizations/${id}/audit-logs`;
const FLOOR = (id: string) => `/api/v1/organizations/${id}/audit-retention-floor`;

interface Kind {
  readonly label: string;
  readonly role?: string;
  readonly custom?: boolean;
  readonly orgRole?: string;
  readonly status: number;
}
const KINDS: readonly Kind[] = [
  { label: "workspace owner", role: "owner", status: 200 },
  { label: "workspace admin", role: "admin", status: 200 },
  { label: "workspace editor", role: "editor", status: 403 },
  { label: "workspace approver", role: "approver", status: 403 },
  { label: "workspace viewer", role: "viewer", status: 403 },
  { label: "a custom role without audit.read", custom: true, status: 403 },
  { label: "organization admin with no seat", orgRole: "admin", status: 200 },
  { label: "organization member with no seat", orgRole: "member", status: 404 },
];

async function enrol(kind: Kind): Promise<User> {
  const user = await signedUser(fx, "audit-kind");
  // A workspace holds one Owner, so the Owner row reads the founder's own session.
  if (kind.role === "owner") return founder;
  if (kind.role) await addWorkspaceMember(fx, ws, user.id, kind.role);
  if (kind.orgRole) await addOrganizationMember(fx, org, user.id, kind.orgRole);
  if (kind.custom) {
    await fx.admin(async (a) => {
      const role = await a.query(
        "INSERT INTO app.roles (workspace_id, key, name, permissions) VALUES ($1, $2, 'No audit', ARRAY['posts.view']) RETURNING id",
        [ws, unique("auditless")],
      );
      await a.query(
        "INSERT INTO app.workspace_members (workspace_id, user_id, role_id, status) VALUES ($1, $2, $3, 'active')",
        [ws, user.id, role.rows[0].id],
      );
    });
  }
  return user;
}

describe("who may read the workspace audit log and its verification", () => {
  it.each(KINDS)("$label: list and verify answer $status, and a refused caller sees no row", async (kind) => {
    const user = await enrol(kind);
    // The verify route exists: an owner reads it, so a 404 for the others is the refusal and not a missing route.
    expect((await get(VERIFY(ws), founder.cookie)).status).toBe(200);
    for (const path of [LIST(ws), VERIFY(ws)]) {
      const answer = await get(path, user.cookie);
      const text = await answer.text();
      expect(answer.status).toBe(kind.status);
      if (kind.status !== 200) expect(text).not.toContain("req-seed");
    }
  });

  it("no session and a portal device cookie both answer 401 and no row", async () => {
    const world = await plantPortal(fx, org, founder.id, { state: "consumed", workspace: ws });
    for (const cookie of ["", `${DEVICE_COOKIE}=${world.device}`]) {
      for (const path of [LIST(ws), VERIFY(ws)]) {
        const answer = await get(path, cookie);
        expect(answer.status).toBe(401);
        expect(await answer.text()).not.toContain("req-seed");
      }
    }
  });
});

describe("verify over a range", () => {
  it("answers one entry per day for 31 days and refuses 32, a day before the cut-off, and a reversed range", async () => {
    const user = await enrol({ label: "admin", role: "admin", status: 200 });
    const ok = await get(VERIFY(ws, isoDay(31), isoDay(1)), user.cookie);
    expect(ok.status).toBe(200);
    expect((await asJson(ok)).data).toHaveLength(31);
    for (const [from, to] of [
      [isoDay(32), isoDay(1)],
      [isoDay(900), isoDay(899)],
      [isoDay(1), isoDay(3)],
    ] as const) {
      const answer = await get(VERIFY(ws, from, to), user.cookie);
      expect([answer.status, (await asJson(answer)).error.code]).toEqual([400, "validation_failed"]);
    }
  });

  it("needs no step-up and writes no audit row", async () => {
    const user = await enrol({ label: "admin", role: "admin", status: 200 });
    await staleStepUp(user);
    const count = () =>
      fx.admin(async (a) => (await a.query("SELECT count(*)::int AS n FROM app.audit_logs")).rows[0].n);
    const before = await count();
    expect((await get(VERIFY(ws), user.cookie)).status).toBe(200);
    expect(await count()).toBe(before);
  });
});

describe("the organization audit log", () => {
  let orgAdmin: User;
  let wsTwo: string;
  beforeAll(async () => {
    orgAdmin = await signedUser(fx, "audit-org-admin");
    await addOrganizationMember(fx, org, orgAdmin.id, "admin");
    wsTwo = await seedWorkspace(fx, org);
    await seedRows(wsTwo, org, 1);
  });

  it("an organization admin reads the rows of every workspace of the organization and no other organization's", async () => {
    const otherOrg = await seedOrganization(fx, (await signedUser(fx, "audit-other-founder")).id);
    const otherWs = await seedWorkspace(fx, otherOrg);
    const foreign = await seedRows(otherWs, otherOrg, 1);
    const answer = await get(ORG_LOG(org), orgAdmin.cookie);
    expect(answer.status).toBe(200);
    const body = await asJson(answer);
    const spaces = new Set(body.data.map((row: { workspace_id: string }) => row.workspace_id));
    expect(spaces).toContain(ws);
    expect(spaces).toContain(wsTwo);
    expect(JSON.stringify(body)).not.toContain(foreign.ids[0]);
  });

  it.each([
    [
      "an organization member",
      () =>
        signedUser(fx, "audit-member").then(async (u) => {
          await addOrganizationMember(fx, org, u.id, "member");
          return u;
        }),
      404,
    ],
    [
      "a workspace owner who holds no organization role",
      () =>
        signedUser(fx, "audit-ws-owner").then(async (u) => {
          await addWorkspaceMember(fx, await seedWorkspace(fx, org), u.id, "owner");
          return u;
        }),
      404,
    ],
  ] as const)("%s is refused", async (_label, make, status) => {
    expect((await get(ORG_LOG(org), orgAdmin.cookie)).status).toBe(200);
    const user = await make();
    const answer = await get(ORG_LOG(org), user.cookie);
    expect(answer.status).toBe(status);
    expect(await answer.text()).not.toContain("req-seed");
  });
});

describe("the organization audit log: other organizations and sizes", () => {
  it("an admin of organization B is refused for organization A", async () => {
    const founderB = await signedUser(fx, "audit-b-owner");
    const orgB = await seedOrganization(fx, founderB.id);
    expect((await get(ORG_LOG(orgB), founderB.cookie)).status).toBe(200);
    expect((await get(ORG_LOG(org), founderB.cookie)).status).toBe(404);
  });

  it("an organization of more than 500 workspaces answers the pick-one refusal", async () => {
    const big = await seedOrganization(fx, founder.id);
    await fx.admin((a) =>
      a.query(
        "INSERT INTO app.workspaces (organization_id, name, slug) SELECT $1, 'bulk-' || n, 'bulk-' || n FROM generate_series(1, 501) AS n",
        [big],
      ),
    );
    const answer = await get(ORG_LOG(big), founder.cookie);
    expect([answer.status, (await asJson(answer)).error.code]).toEqual([409, "limit_reached"]);
  });

  it("a personal organization has no organization log", async () => {
    const owner = await signedUser(fx, "audit-personal");
    const personal = await fx.admin(async (a) => {
      const made = await a.query(
        "INSERT INTO app.organizations (name, slug, type) VALUES ($1, $1, 'personal') RETURNING id",
        [unique("personal")],
      );
      await a.query(
        "INSERT INTO app.organization_members (organization_id, user_id, org_role) VALUES ($1, $2, 'owner')",
        [made.rows[0].id, owner.id],
      );
      return made.rows[0].id as string;
    });
    expect((await get(ORG_LOG(org), founder.cookie)).status).toBe(200);
    expect((await get(ORG_LOG(personal), owner.cookie)).status).toBe(404);
  });
});

describe("the organization audit log: filters", () => {
  it("narrows by action, actor, resource and date range like the workspace log", async () => {
    const reader = await signedUser(fx, "audit-org-filter");
    await addOrganizationMember(fx, org, reader.id, "admin");
    const space = await seedWorkspace(fx, org);
    const [one, two] = await fx.admin(async (a) => [
      await seedChainDay(a, {
        workspace: space,
        organization: org,
        day: TODAY,
        rows: 1,
        actor: "filter-actor-1",
      }),
      await seedChainDay(a, {
        workspace: space,
        organization: org,
        day: TODAY,
        rows: 1,
        minuteOffset: 5,
        actor: "filter-actor-2",
        action: "invitation.created",
      }),
    ]);
    const idsOf = async (query: string) =>
      (await asJson(await get(`${ORG_LOG(org)}${query}`, reader.cookie))).data
        .filter((row) => row.workspace_id === space)
        .map((row) => row.id);
    expect(await idsOf("?action=invitation.created")).toEqual([two?.ids[0]]);
    expect(await idsOf("?actor=filter-actor-1")).toEqual([one?.ids[0]]);
    expect(await idsOf("?resource_kind=nothing")).toEqual([]);
    expect((await idsOf(`?from=${TODAY}&to=${TODAY}`)).length).toBe(2);
    expect(await idsOf(`?to=${isoDay(1)}`)).toEqual([]);
  });
});

describe("the organization retention floor", () => {
  it("is set only by an organization owner with a recent step-up, and the change shows in the organization log", async () => {
    const wsOwner = await signedUser(fx, "audit-floor-ws-owner");
    await addWorkspaceMember(fx, await seedWorkspace(fx, org), wsOwner.id, "owner");
    const orgAdmin = await signedUser(fx, "audit-floor-org-admin");
    await addOrganizationMember(fx, org, orgAdmin.id, "admin");
    for (const user of [wsOwner, orgAdmin]) {
      const refused = await put(FLOOR(org), user.cookie, { months: 36 });
      expect([403, 404]).toContain(refused.status);
    }
    await staleStepUp(founder);
    const stale = await put(FLOOR(org), founder.cookie, { months: 36 });
    expect([stale.status, (await asJson(stale)).error.code]).toEqual([403, "step_up_required"]);
    const fresh = await signedUser(fx, "audit-floor-owner");
    await addOrganizationMember(fx, org, fresh.id, "owner");
    expect((await put(FLOOR(org), fresh.cookie, { months: 36 })).status).toBe(200);
    const log = await asJson(await get(ORG_LOG(org), orgAdmin.cookie));
    expect(log.data.map((row: { action: string }) => row.action)).toContain("audit.retention_changed");
  });
});

describe("rows hold opaque ids, and an erased actor", () => {
  it("shows an erased user's row as deleted while the chain of its day still verifies", async () => {
    const gone = randomUUID();
    const workspace = await seedWorkspace(fx, org);
    await fx.admin((a) =>
      a.query(`INSERT INTO auth."user" (id, name, email) VALUES ($1, 'erased-person', $2)`, [
        gone,
        `${gone}@example.test`,
      ]),
    );
    const day = isoDay(5);
    const seeded = await fx.admin((a) => seedChainDay(a, { workspace, organization: org, day, actor: gone }));
    await fx.admin((a) => a.query(`DELETE FROM auth."user" WHERE id = $1`, [gone]));
    const reader = await signedUser(fx, "audit-erased-reader");
    await addWorkspaceMember(fx, workspace, reader.id, "owner");
    const page = await asJson(await get(`${LIST(workspace)}?limit=10`, reader.cookie));
    const row = page.data.find((r: { id: string }) => r.id === seeded.ids[0]);
    expect(row).toMatchObject({ actor_ref: gone, actor_deleted: true, actor_name: null });
    const broken = await fx.admin((a) =>
      a.query("SELECT id FROM app.audit_chain_check($1::date) WHERE workspace_id = $2", [day, workspace]),
    );
    expect(broken.rows).toEqual([]);
  });

  it("holds no name, email or address of a person, and no invitee email, in a row or in its hash input", async () => {
    const email = `${unique("opaque-actor")}@example.test`;
    const peer = "198.51.100.77";
    const cookie = await fx.signedIn(email, peer);
    const space = await seedWorkspace(fx, org);
    const id = (await fx.admin((a) => a.query('SELECT id FROM auth."user" WHERE email = $1', [email])))
      .rows[0].id;
    await addWorkspaceMember(fx, space, id, "owner");
    const invitee = `${unique("opaque-invitee")}@example.test`;
    const invited = await fx.request(`/api/v1/workspaces/${space}/invitations`, {
      method: "POST",
      headers: { cookie },
      body: { email: invitee, role_key: "viewer" },
      peer,
    });
    expect(invited.status).toBe(201);
    const text = await fx.admin(
      async (a) =>
        (
          await a.query(
            `SELECT string_agg(to_jsonb(l)::text || jsonb_build_array(l.id, l.workspace_id, l.actor_ref, l.metadata)::text, ' ') AS text
           FROM app.audit_logs l WHERE l.actor_ref = $1 OR l.workspace_id = $2`,
            [id, space],
          )
        ).rows[0].text as string,
    );
    expect(text).toContain(id);
    for (const secret of [email, invitee, peer]) expect(text).not.toContain(secret);
  });
});
