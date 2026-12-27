import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addWorkspaceMember, seedOrganization, seedWorkspace, signedUser } from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

type User = { id: string; cookie: string };
let fx: Fixture;
let ws: string;
let owner: User;
let editor: User;

beforeAll(async () => {
  fx = await startFixture();
  const orgOwner = await signedUser(fx, "roles-org");
  ws = await seedWorkspace(fx, await seedOrganization(fx, orgOwner.id));
  owner = await signedUser(fx, "roles-owner");
  editor = await signedUser(fx, "roles-editor");
  await addWorkspaceMember(fx, ws, owner.id, "owner");
  await addWorkspaceMember(fx, ws, editor.id, "editor");
});
afterAll(() => fx.close());

const base = (id = ws) => `/api/v1/workspaces/${id}/roles`;
const send = (who: User, method: string, path: string, body?: Record<string, unknown>) =>
  fx.request(path, { method, headers: { cookie: who.cookie }, ...(body ? { body } : {}) });
const errorOf = async (answer: Response) => {
  const { error } = (await answer.json()) as { error: { code: string; details?: { reason?: string } } };
  return [answer.status, error.code, error.details?.reason];
};
const dataOf = async (answer: Response) => ((await answer.json()) as { data: Record<string, unknown> }).data;
const create = (who: User, name: string, permissions: string[]) =>
  send(who, "POST", base(), { name, permissions });
let counter = 0;
const named = () => `Role ${++counter} ${crypto.randomUUID().slice(0, 6)}`;

describe("the roles of a workspace", () => {
  it("an Owner creates, lists, edits and archives a custom role, and the list names the impact", async () => {
    const name = named();
    const made = await create(owner, name, ["posts.view", "library.view"]);
    expect(made.status).toBe(201);
    const role = (await dataOf(made)) as { id: string };
    const listed = (await dataOf(await send(owner, "GET", base()))) as unknown as Array<
      Record<string, unknown>
    >;
    const mine = listed.find((row) => row.id === role.id);
    expect(mine).toMatchObject({ name, custom: true, member_count: 0, invitation_count: 0 });
    expect(mine?.key).toMatch(/^custom_[0-9a-f]+$/);
    expect(
      listed
        .filter((row) => row.custom === false)
        .map((row) => row.key)
        .sort(),
    ).toEqual(["admin", "approver", "editor", "owner", "viewer"]);
    const renamed = named();
    expect(
      (await send(owner, "PATCH", `${base()}/${role.id}`, { name: renamed, permissions: ["posts.view"] }))
        .status,
    ).toBe(200);
    expect((await send(owner, "DELETE", `${base()}/${role.id}`)).status).toBe(200);
    const after = (await dataOf(await send(owner, "GET", base()))) as unknown as Array<
      Record<string, unknown>
    >;
    expect(after.some((row) => row.id === role.id)).toBe(false);
  });

  it("refuses a list the guard refuses, with the same answer from the route and from the database", async () => {
    const unknown = await create(owner, named(), ["posts.view", "nothing.here"]);
    const ownerOnly = await create(owner, named(), ["posts.view", "workspace.danger"]);
    const withoutView = await create(owner, named(), ["library.view"]);
    const empty = await create(owner, named(), []);
    expect(await Promise.all([unknown, ownerOnly, withoutView, empty].map(errorOf))).toEqual([
      [400, "validation_failed", undefined],
      [400, "validation_failed", undefined],
      [400, "validation_failed", undefined],
      [400, "validation_failed", undefined],
    ]);
  });
});

describe("who reaches the roles of a workspace", () => {
  it("is refused to a member without settings.manage, and only an Owner or Admin reads the list", async () => {
    const answers = await Promise.all([send(editor, "GET", base()), create(editor, named(), ["posts.view"])]);
    expect(await Promise.all(answers.map(errorOf))).toEqual([
      [403, "forbidden", undefined],
      [403, "forbidden", undefined],
    ]);
  });

  it("archiving a role that a member holds answers 409 role_in_use, and that member's codes open the members route", async () => {
    const made = await dataOf(await create(owner, named(), ["posts.view", "settings.manage"]));
    const lead = await signedUser(fx, "roles-lead");
    await addWorkspaceMember(fx, ws, lead.id, "viewer");
    const key = (
      (await dataOf(await send(owner, "GET", base()))) as unknown as Array<Record<string, unknown>>
    ).find((row) => row.id === (made as { id: string }).id)?.key as string;
    const assigned = await send(owner, "PATCH", `/api/v1/workspaces/${ws}/members/${lead.id}`, {
      role_key: key,
    });
    expect(assigned.status).toBe(200);
    // A custom role holding settings.manage reaches a route that needs it; a viewer did not.
    expect((await send(lead, "GET", `/api/v1/workspaces/${ws}/members`)).status).toBe(200);
    expect(await errorOf(await send(owner, "DELETE", `${base()}/${(made as { id: string }).id}`))).toEqual([
      409,
      "conflict",
      "role_in_use",
    ]);
  });

  it("answers a role of another workspace and an unknown role alike", async () => {
    const other = await seedWorkspace(fx, await seedOrganization(fx, owner.id));
    await addWorkspaceMember(fx, other, owner.id, "owner");
    const foreign = (await dataOf(
      await send(owner, "POST", base(other), { name: named(), permissions: ["posts.view"] }),
    )) as { id: string };
    const answers = await Promise.all([
      send(owner, "DELETE", `${base()}/${foreign.id}`),
      send(owner, "DELETE", `${base()}/${crypto.randomUUID()}`),
    ]);
    const [foreignAnswer, unknownAnswer] = await Promise.all(answers.map(errorOf));
    expect(foreignAnswer).toEqual(unknownAnswer);
    expect(foreignAnswer?.[0]).toBe(404);
  });

  it("the workspace list carries the name and the codes of the caller's role", async () => {
    const answer = await send(editor, "GET", "/api/v1/workspaces");
    const rows = ((await answer.json()) as { data: Array<Record<string, unknown>> }).data;
    const mine = rows.find((row) => row.id === ws);
    expect(mine).toMatchObject({ role: "editor", role_name: "Editor" });
    expect(mine?.permissions).toEqual(expect.arrayContaining(["posts.edit", "library.edit"]));
    expect(mine?.permissions).not.toContain("settings.manage");
  });
});
