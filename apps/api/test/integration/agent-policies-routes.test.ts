import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addOrganizationMember,
  addWorkspaceMember,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

type User = { id: string; cookie: string };
let fx: Fixture;
let org: string;
let ws: string;
let owner: User;
let admin: User;
let editor: User;

const POLICIES = () => `/api/v1/workspaces/${ws}/agent-policies`;
const call = (path: string, who: User, method: string, body?: unknown) =>
  fx.request(path, { method, headers: { cookie: who.cookie }, body });
type Policy = {
  id: string;
  kind: string;
  name: string;
  mode: string;
  daily_post_cap: number;
  posts_used_today: number;
  version: number;
};
const policies = async (who: User) =>
  ((await (await call(POLICIES(), who, "GET")).json()) as { data: Policy[] }).data;

async function newKeyPolicy(): Promise<string> {
  const before = new Set((await policies(owner)).map((row) => row.id));
  const made = await call(`/api/v1/organizations/${org}/api-keys`, owner, "POST", {
    name: "agent-policy-route-key",
    scopes: ["posts:read"],
    workspace_ids: [ws],
  });
  expect(made.status).toBe(201);
  const fresh = (await policies(owner)).find((row) => !before.has(row.id));
  return (fresh as Policy).id;
}

beforeAll(async () => {
  fx = await startFixture();
  [owner, admin, editor] = await Promise.all([
    signedUser(fx, "agent-policy-owner"),
    signedUser(fx, "agent-policy-admin"),
    signedUser(fx, "agent-policy-editor"),
  ]);
  org = await seedOrganization(fx, owner.id);
  ws = await seedWorkspace(fx, org);
  await addWorkspaceMember(fx, ws, owner.id, "owner");
  await addWorkspaceMember(fx, ws, admin.id, "admin");
  await addWorkspaceMember(fx, ws, editor.id, "editor");
  await addOrganizationMember(fx, org, admin.id, "member");
}, 60_000);
afterAll(() => fx.close());

describe("the agent policies of a workspace", () => {
  it("lists a new key's policy as bounded with a cap of three and nothing used today", async () => {
    const id = await newKeyPolicy();
    const row = (await policies(admin)).find((entry) => entry.id === id);
    expect(row).toMatchObject({
      kind: "key",
      name: "agent-policy-route-key",
      mode: "bounded",
      daily_post_cap: 3,
      posts_used_today: 0,
    });
  });

  it("lets an Admin save a policy as supervised and as bounded again, and refuses an Editor", async () => {
    const id = await newKeyPolicy();
    const body = {
      expected_version: 1,
      mode: "supervised",
      daily_post_cap: 2,
      allowed_kinds: ["create_draft"],
    };
    const refused = await call(`${POLICIES()}/${id}`, editor, "PUT", body);
    expect([refused.status, ((await refused.json()) as { error: { code: string } }).error.code]).toEqual([
      403,
      "forbidden",
    ]);
    expect((await call(`${POLICIES()}/${id}`, admin, "PUT", body)).status).toBe(200);
    expect((await policies(owner)).find((row) => row.id === id)).toMatchObject({
      mode: "supervised",
      daily_post_cap: 2,
    });
    const widened = {
      expected_version: 2,
      mode: "bounded",
      daily_post_cap: 2,
      allowed_kinds: ["create_draft"],
    };
    expect((await call(`${POLICIES()}/${id}`, admin, "PUT", widened)).status).toBe(200);
    expect((await policies(owner)).find((row) => row.id === id)?.mode).toBe("bounded");
  });

  it("refuses a save made from a version that has since changed, and changes nothing", async () => {
    const id = await newKeyPolicy();
    const save = (daily_post_cap: number) =>
      call(`${POLICIES()}/${id}`, admin, "PUT", {
        expected_version: 1,
        mode: "bounded",
        daily_post_cap,
        allowed_kinds: ["create_draft"],
      });
    expect((await save(5)).status).toBe(200);
    const late = await save(9);
    const { error } = (await late.json()) as { error: { details?: { reason?: string } } };
    expect([late.status, error.details?.reason]).toEqual([409, "version_changed"]);
    expect((await policies(owner)).find((row) => row.id === id)).toMatchObject({
      daily_post_cap: 5,
      version: 2,
    });
  });
});

interface OriginsCase {
  readonly policy?: { readonly covered: string[] | null; readonly active: boolean };
  readonly marked: string[];
}
const ORIGIN_CASES: [string, OriginsCase][] = [
  ["a policy of every origin", { policy: { covered: null, active: true }, marked: ["api", "mcp", "cli"] }],
  ["a policy of mcp only", { policy: { covered: ["mcp"], active: true }, marked: ["mcp"] }],
  ["a policy that is not active", { policy: { covered: null, active: false }, marked: [] }],
  ["no policy", { marked: [] }],
];

const listedIn = async (workspace: string) => {
  const answer = await call(`/api/v1/workspaces/${workspace}/agent-policies`, owner, "GET");
  return ((await answer.json()) as { data: (Policy & { approval_origins: string[] })[] }).data;
};

/** A new key of the workspace that acts for the person, named by the id of its policy. */
async function agentOf(workspace: string, person: User): Promise<string> {
  const before = new Set((await listedIn(workspace)).map((row) => row.id));
  const made = await call(`/api/v1/organizations/${org}/api-keys`, owner, "POST", {
    name: "origins-key",
    scopes: ["posts:read"],
    workspace_ids: [workspace],
  });
  expect(made.status).toBe(201);
  const id = (await listedIn(workspace)).find((row) => !before.has(row.id))?.id as string;
  await fx.admin((client) =>
    client.query(
      `UPDATE app.api_keys SET created_by_actor_ref = $1
        WHERE id = (SELECT api_key_id FROM app.agent_policies WHERE id = $2)`,
      [person.id, id],
    ),
  );
  return id;
}

async function onlyPolicy(workspace: string, policy: OriginsCase["policy"]): Promise<void> {
  await fx.admin(async (client) => {
    await client.query("DELETE FROM app.approval_policies WHERE workspace_id = $1", [workspace]);
    if (policy === undefined) return;
    await client.query(
      "INSERT INTO app.approval_policies (workspace_id, covered_origins, active) VALUES ($1, $2, $3)",
      [workspace, policy.covered, policy.active],
    );
  });
}

describe("the origins an agent's posts would wait at", () => {
  let team: string;
  // One agent each for a marked person, an unmarked person and an Owner who carries the mark all the same.
  const agents = new Map<"marked" | "unmarked" | "owner", string>();

  beforeAll(async () => {
    const [marked, unmarked] = await Promise.all([
      signedUser(fx, "origins-marked"),
      signedUser(fx, "origins-unmarked"),
    ]);
    team = await seedWorkspace(fx, org);
    await addWorkspaceMember(fx, team, owner.id, "owner");
    await addWorkspaceMember(fx, team, marked.id, "editor");
    await addWorkspaceMember(fx, team, unmarked.id, "editor");
    agents.set("marked", await agentOf(team, marked));
    agents.set("unmarked", await agentOf(team, unmarked));
    agents.set("owner", await agentOf(team, owner));
    await fx.admin((client) =>
      client.query(
        "UPDATE app.workspace_members SET needs_approval = true WHERE workspace_id = $1 AND user_id = ANY ($2)",
        [team, [marked.id, owner.id]],
      ),
    );
  });

  it.each(ORIGIN_CASES)("are listed for a marked person's agent only, with %s", async (_name, given) => {
    await onlyPolicy(team, given.policy);
    const found = new Map((await listedIn(team)).map((row) => [row.id, row.approval_origins]));
    expect([...agents].map(([who, id]) => [who, found.get(id)])).toEqual([
      ["marked", given.marked],
      ["unmarked", []],
      ["owner", []],
    ]);
  });
});

interface Named {
  name: string;
  public_id: string | null;
  holder_name: string | null;
  granted_at: string | null;
}
const namedIn = async (name: string) =>
  ((await policies(owner)) as unknown as Named[]).filter((row) => row.name === name);

// One app, connected by one person: the name alone does not tell their two cards apart.
const connectFor = (clientId: string, person: User) =>
  fx.admin(async (client) => {
    const grant = await client.query(
      `INSERT INTO app.oauth_workspace_grants (client_id, user_id, workspace_id, scopes)
       VALUES ($1, $2, $3, '{posts:read}') RETURNING id`,
      [clientId, person.id, ws],
    );
    await client.query(
      `INSERT INTO app.agent_policies (workspace_id, oauth_grant_id, mode, daily_post_cap, allowed_kinds)
       VALUES ($1, $2, 'bounded', 3, '{schedule}')`,
      [ws, grant.rows[0].id],
    );
  });

describe("agents of one name", () => {
  it("are told apart for two keys by the public part of each", async () => {
    await newKeyPolicy();
    await newKeyPolicy();
    const rows = await namedIn("agent-policy-route-key");
    expect(new Set(rows.map((row) => row.public_id)).size).toBe(rows.length);
    expect(rows.length).toBeGreaterThan(1);
    expect(rows[0]).toMatchObject({ holder_name: null, granted_at: null });
  });

  it("are told apart for one app by who connected it and when", async () => {
    await fx.admin((client) =>
      client.query(
        `INSERT INTO auth.oauth_client (client_id, name, redirect_uris)
         VALUES ('one-name-app', 'One name', '{https://client.example.test/cb}')`,
      ),
    );
    // Accounts made by the helper share one display name.
    await fx.admin((client) =>
      client.query(`UPDATE auth."user" SET name = 'Second person' WHERE id = $1`, [admin.id]),
    );
    await connectFor("one-name-app", owner);
    await connectFor("one-name-app", admin);
    const rows = await namedIn("One name");
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((row) => row.holder_name)).size).toBe(2);
    for (const row of rows) {
      expect(row.public_id).toBeNull();
      expect(Date.parse(row.granted_at ?? "")).toBeGreaterThan(0);
    }
  });
});

describe("an agent policy that allows nothing", () => {
  it("is saved, and saving it again changes nothing", async () => {
    const id = await newKeyPolicy();
    const save = (expected_version: number) =>
      call(`${POLICIES()}/${id}`, admin, "PUT", {
        expected_version,
        mode: "bounded",
        daily_post_cap: 3,
        allowed_kinds: [],
      });
    expect((await save(1)).status).toBe(200);
    expect((await save(2)).status).toBe(200);
    expect((await policies(owner)).find((row) => row.id === id)).toMatchObject({
      allowed_kinds: [],
      version: 2,
    });
  });
});
