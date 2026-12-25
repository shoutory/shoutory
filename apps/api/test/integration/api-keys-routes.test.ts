import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { API_KEY_PATTERN, parseApiKey } from "../../src/auth/api-key.js";
import { sendAsSessionsEnd } from "../support/session-ends.js";
import {
  addOrganizationMember,
  addWorkspaceMember,
  seedOrganization,
  seedWorkspace,
  signedUser,
  userIdOf,
} from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";
import { company } from "./auth/sso-support.js";

type User = { id: string; cookie: string };
let fx: Fixture;
let org: string;
let ws: string;
let owner: User;
let editor: User;
let teammate: User;

const KEYS = (workspace: string) => `/api/v1/workspaces/${workspace}/api-keys`;
const call = (path: string, who: User, method: string, body?: unknown) =>
  fx.request(path, { method, headers: { cookie: who.cookie }, body });
const create = (who: User, body: Record<string, unknown>) =>
  call(`/api/v1/organizations/${org}/api-keys`, who, "POST", { workspace_ids: [ws], ...body });
const codeOf = async (answer: Response) => ((await answer.json()) as { error: { code: string } }).error.code;
type Listed = {
  id: string;
  public_id: string;
  creator_id: string | null;
  creator_name: string | null;
  revoked_at: string | null;
};
const list = async (who: User, query = "") => {
  const answer = await call(`${KEYS(ws)}${query}`, who, "GET");
  const body = (await answer.json()) as { data: Listed[]; meta: { next_cursor: string | null } };
  return { status: answer.status, rows: body.data, next: body.meta?.next_cursor };
};

beforeAll(async () => {
  fx = await startFixture();
  [owner, editor, teammate] = await Promise.all([
    signedUser(fx, "key-routes-owner"),
    signedUser(fx, "key-routes-editor"),
    signedUser(fx, "key-routes-teammate"),
  ]);
  org = await seedOrganization(fx, owner.id);
  ws = await seedWorkspace(fx, org);
  await addWorkspaceMember(fx, ws, owner.id, "owner");
  await addWorkspaceMember(fx, ws, editor.id, "editor");
  await addWorkspaceMember(fx, ws, teammate.id, "admin");
  await addOrganizationMember(fx, org, editor.id, "member");
  await addOrganizationMember(fx, org, teammate.id, "member");
}, 60_000);
afterAll(() => fx.close());

describe("creating a key", () => {
  it("answers 201 with the key once; the list then shows its public id and never the secret", async () => {
    const answer = await create(owner, { name: "route-created", scopes: ["posts:read"] });
    const made = (await answer.json()) as { data: { id: string; key: string; public_id: string } };
    expect([answer.status, API_KEY_PATTERN.test(made.data.key)]).toEqual([201, true]);
    expect(made.data.public_id).toBe(parseApiKey(made.data.key)?.publicId);
    const { rows } = await list(owner);
    const row = rows.find((r) => r.id === made.data.id);
    expect(row?.public_id).toBe(made.data.public_id);
    expect(JSON.stringify(rows)).not.toContain(parseApiKey(made.data.key)?.secret);
  });

  it("makes no key for a session that ends while the request is under way", async () => {
    const who = await signedUser(fx, "key-routes-ended");
    await addWorkspaceMember(fx, ws, who.id, "admin");
    await addOrganizationMember(fx, org, who.id, "member");
    const answer = await sendAsSessionsEnd(fx, who.id, () =>
      create(who, { name: "route-too-late", scopes: ["posts:read"] }),
    );
    expect(answer.status).toBe(401);
    const made = await fx.admin(
      async (a) => (await a.query("SELECT 1 FROM app.api_keys WHERE name = 'route-too-late'")).rows,
    );
    expect(made).toEqual([]);
  });

  it.each([
    ["a role without the permission to manage developers", () => editor, ["posts:read"], 404],
    ["a scope outside the catalog", () => owner, ["posts:read", "no:such"], 400],
  ])("refuses %s", async (_name, who, scopes, status) => {
    const answer = await create(who(), { name: "route-refused", scopes });
    expect(answer.status).toBe(status);
    const stored = await fx.admin(
      async (a) =>
        (await a.query("SELECT count(*)::int AS n FROM app.api_keys WHERE name = 'route-refused'")).rows[0]
          .n as number,
    );
    expect(stored).toBe(0);
  });
});

const removePassword = (id: string) =>
  fx.admin((a) =>
    a.query("DELETE FROM auth.account WHERE user_id = $1 AND provider_id = 'credential'", [id]),
  );
const signedInBy = async (email: string): Promise<User> => {
  const cookie = await fx.signedIn(email);
  return { id: await userIdOf(fx, email), cookie };
};
const socialOnly = async () => {
  const person = await signedInBy("social-only@example.test");
  await removePassword(person.id);
  return person;
};
const companyOnly = async () => {
  const { domain } = await company(fx);
  const person = await signedInBy(`person@${domain}`);
  await removePassword(person.id);
  await fx.admin((a) =>
    a.query("UPDATE app.organization_sso_domains SET enforced = true WHERE domain = $1", [domain]),
  );
  return person;
};
const passwordOnly = () => signedInBy("password-only@example.test");
const factorOnly = async () => {
  const made = await fx.enrolled("factor-only@example.test");
  const person = { id: await userIdOf(fx, made.email), cookie: made.jar.header.cookie as string };
  await removePassword(person.id);
  return person;
};

describe("a refused step-up says what the person can actually do", () => {
  it.each<[string, () => Promise<{ id: string; cookie: string }>, Record<string, string>]>([
    ["signs in with a social account only", socialOnly, { method: "none" }],
    ["signs in through the company", companyOnly, { method: "none", reset: "sso" }],
    ["has a password and no second factor", passwordOnly, { method: "password" }],
    ["has a second factor and no password", factorOnly, { method: "totp" }],
  ])("for a person who %s", async (_name, make, details) => {
    const person = await make();
    const organization = await seedOrganization(fx, person.id);
    const workspace = await seedWorkspace(fx, organization);
    await addWorkspaceMember(fx, workspace, person.id, "owner");
    await fx.admin((a) =>
      a.query(
        "UPDATE app.session_step_ups SET at = clock_timestamp() - interval '11 minutes' WHERE user_id = $1",
        [person.id],
      ),
    );
    const answer = await call(`/api/v1/organizations/${organization}/api-keys`, person, "POST", {
      workspace_ids: [workspace],
      name: "route-step-up",
      scopes: ["posts:read"],
    });
    const { error } = (await answer.json()) as { error: { code: string; details?: unknown } };
    expect([answer.status, error.code, error.details]).toEqual([403, "step_up_required", details]);
    const stored = await fx.admin(
      async (a) =>
        (
          await a.query("SELECT count(*)::int AS n FROM app.api_keys WHERE organization_id = $1", [
            organization,
          ])
        ).rows[0].n as number,
    );
    expect(stored).toBe(0);
  });
});

describe("creating a key on an archived workspace", () => {
  it("answers 409 workspace_archived and stores no key", async () => {
    const archived = await seedWorkspace(fx, org);
    await addWorkspaceMember(fx, archived, owner.id, "owner");
    await fx.admin((a) => a.query("UPDATE app.workspaces SET archived_at = now() WHERE id = $1", [archived]));
    const answer = await call(`/api/v1/organizations/${org}/api-keys`, owner, "POST", {
      workspace_ids: [archived],
      name: "route-archived",
      scopes: ["posts:read"],
    });
    const body = (await answer.json()) as { error: { code: string; details?: { reason?: string } } };
    expect([answer.status, body.error.details?.reason]).toEqual([409, "workspace_archived"]);
    const stored = await fx.admin(
      async (a) =>
        (await a.query("SELECT count(*)::int AS n FROM app.api_keys WHERE name = 'route-archived'")).rows[0]
          .n as number,
    );
    expect(stored).toBe(0);
  });
});

describe("listing keys", () => {
  it("answers a member without the permission to manage developers 403", async () => {
    expect((await list(editor)).status).toBe(403);
  });

  it("pages by cursor without a repeat or a gap, newest first", async () => {
    for (const n of [1, 2, 3]) await create(owner, { name: `paged-${n}`, scopes: ["posts:read"] });
    const all = (await list(owner, "?limit=100")).rows.map((r) => r.id);
    const seen: string[] = [];
    let cursor: string | null | undefined;
    do {
      const page = await list(owner, `?limit=2${cursor ? `&cursor=${cursor}` : ""}`);
      expect(page.rows.length).toBeLessThanOrEqual(2);
      seen.push(...page.rows.map((r) => r.id));
      cursor = page.next;
    } while (cursor);
    expect(seen).toEqual(all);
    expect(new Set(seen).size).toBe(seen.length);
  });

  it("shows a null creator name for a creator who has been erased", async () => {
    const ghost = "018f0000-0000-7000-8000-0000000000aa";
    const key = await fx.admin(
      async (a) =>
        (
          await a.query(
            `WITH k AS (INSERT INTO app.api_keys (organization_id, public_id, secret_hmac, name, scopes, expires_at,
               created_by_actor_ref) VALUES ($1, 'GHOSTKEY00000001', decode(repeat('ab', 32), 'hex'), 'ghost-made',
               ARRAY['posts:read'], now() + interval '30 days', $3) RETURNING id)
             INSERT INTO app.api_key_workspaces (api_key_id, organization_id, workspace_id)
               SELECT id, $1, $2 FROM k RETURNING api_key_id`,
            [org, ws, ghost],
          )
        ).rows[0].api_key_id as string,
    );
    const row = (await list(owner, "?limit=100")).rows.find((r) => r.id === key);
    expect(row?.creator_name).toBeNull();
  });
});

describe("revoking and reassigning a key", () => {
  const made = async (who: User, name: string) =>
    ((await (await create(who, { name, scopes: ["posts:read"] })).json()) as { data: { id: string } }).data
      .id;

  it("answers a person who may not revoke the key with 404, and the key stays live", async () => {
    const id = await made(owner, "not-yours");
    expect((await call(`/api/v1/api-keys/${id}`, editor, "DELETE")).status).toBe(404);
    expect((await list(owner, "?limit=100")).rows.find((r) => r.id === id)?.revoked_at).toBeNull();
  });

  it("reassigns to an active member and refuses a stranger", async () => {
    const id = await made(owner, "to-reassign");
    const stranger = await signedUser(fx, "key-routes-stranger");
    expect(
      (await call(`/api/v1/api-keys/${id}/reassign`, owner, "POST", { user_id: stranger.id })).status,
    ).toBe(400);
    const answer = await call(`/api/v1/api-keys/${id}/reassign`, owner, "POST", { user_id: teammate.id });
    expect(answer.status).toBe(200);
    expect((await list(owner, "?limit=100")).rows.find((r) => r.id === id)?.creator_id).toBe(teammate.id);
  });

  it("gives a key to nobody for a session that ends while the request is under way", async () => {
    const who = await signedUser(fx, "key-routes-reassign-ended");
    const own = await seedWorkspace(fx, org);
    await addWorkspaceMember(fx, own, who.id, "owner");
    await addWorkspaceMember(fx, own, teammate.id, "admin");
    await addOrganizationMember(fx, org, who.id, "member");
    const made = await create(who, {
      name: "reassign-too-late",
      scopes: ["posts:read"],
      workspace_ids: [own],
    });
    const { id } = ((await made.json()) as { data: { id: string } }).data;
    const answer = await sendAsSessionsEnd(fx, who.id, () =>
      call(`/api/v1/api-keys/${id}/reassign`, who, "POST", { user_id: teammate.id }),
    );
    const held = await fx.admin(
      async (a) => (await a.query("SELECT created_by_actor_ref FROM app.api_keys WHERE id = $1", [id])).rows,
    );
    expect([answer.status, held]).toEqual([401, [{ created_by_actor_ref: who.id }]]);
  });

  it("answers a body with an unknown field 400 and a reassign by a non-owner 404", async () => {
    const id = await made(owner, "to-refuse");
    expect(
      (await call(`/api/v1/api-keys/${id}/reassign`, owner, "POST", { user_id: teammate.id, extra: 1 }))
        .status,
    ).toBe(400);
    const refused = await call(`/api/v1/api-keys/${id}/reassign`, editor, "POST", { user_id: owner.id });
    expect([refused.status, await codeOf(refused)]).toEqual([404, "not_found"]);
  });
});

// Last, because it ages every step-up of the fixture.
describe("revoking with no recent step-up", () => {
  it("is allowed on the session policy, and the list then shows the key revoked", async () => {
    const created = await create(owner, { name: "to-revoke", scopes: ["posts:read"] });
    const id = ((await created.json()) as { data: { id: string } }).data.id;
    await fx.admin((a) => a.query("UPDATE app.session_step_ups SET at = at - interval '11 minutes'"));
    expect((await call(`/api/v1/api-keys/${id}`, owner, "DELETE")).status).toBe(200);
    expect((await list(owner, "?limit=100")).rows.find((r) => r.id === id)?.revoked_at).not.toBeNull();
  });
});
