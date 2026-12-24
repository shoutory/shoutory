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
