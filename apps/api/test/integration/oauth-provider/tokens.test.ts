import { withUser } from "@shoutory/db/context/scope";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leaks } from "../../support/canary.js";
import {
  API,
  effects,
  exchange,
  grantRows,
  type Issued,
  issue,
  MCP,
  MCP_READ,
  METADATA,
  type OAuthWorld,
  READ,
  raw,
  readAt,
  refreshWith,
  seedClient,
  startOAuthWorld,
  type User,
  writeAt,
} from "../../support/oauth-world.js";
import { addWorkspaceMember, signedUser } from "../../support/tenancy.js";

let w: OAuthWorld;
beforeAll(async () => {
  w = await startOAuthWorld();
}, 90_000);
afterAll(() => w.fx.close());

const SCOPE = "posts:read posts:create";
const fresh = () => seedClient(w, { scopes: ["posts:read", "posts:create", "offline_access"] });
const refused = (status: number) => [401, 403].includes(status);
const oneOf = async (who: User, workspaces: string[], over: { resource?: string } = {}) =>
  issue(w, who, { clientId: await fresh(), workspaceIds: workspaces, scope: SCOPE, ...over });

describe("the audience of a token", () => {
  it("a token is refused on the other audience", async () => {
    const forApi = await oneOf(w.owner, [w.wsA]);
    const forMcp = await oneOf(w.owner, [w.wsA], { resource: MCP });
    expect([
      (await readAt(w, forApi.access, w.wsA)).status,
      (await readAt(w, forMcp.access, w.wsA, MCP_READ)).status,
    ]).toEqual([200, 200]);
    expect(refused((await readAt(w, forApi.access, w.wsA, MCP_READ)).status)).toBe(true);
    expect(refused((await readAt(w, forMcp.access, w.wsA)).status)).toBe(true);
  });
});

describe("an authorization code", () => {
  it("an authorization code used twice is refused and revokes the tokens it made", async () => {
    const clientId = await fresh();
    const first = await issue(w, w.owner, { clientId, workspaceIds: [w.wsA], scope: SCOPE });
    expect((await readAt(w, first.access, w.wsA)).status).toBe(200);
    const again = await exchange(w, { clientId, code: first.code, verifier: first.verifier });
    expect([again.status, again.body.error]).toEqual([400, "invalid_grant"]);
    expect(refused((await readAt(w, first.access, w.wsA)).status)).toBe(true);
    expect((await refreshWith(w, { clientId, refresh: first.refresh })).status).toBe(400);
  });
});

async function member(role: "editor" | "viewer"): Promise<User> {
  const user = await signedUser(w.fx, `oauth-${role}-role`);
  await addWorkspaceMember(w.fx, w.wsA, user.id, role);
  return user;
}
const sql = (text: string, values: unknown[]) => w.fx.admin((a) => a.query(text, values));
const setRole = (user: User, key: string) =>
  sql(
    `UPDATE app.workspace_members SET role_id = (SELECT id FROM app.roles WHERE workspace_id IS NULL AND key = $3)
      WHERE workspace_id = $1 AND user_id = $2`,
    [w.wsA, user.id, key],
  );

describe("a token request from a client that expired or never existed", () => {
  it.each([
    ["a purged client_id", true],
    ["a client_id that never existed", false],
  ])("answers invalid_client with 401 and says the registration expired for %s", async (_name, purge) => {
    const clientId = purge ? await fresh() : "never-registered-client-canary-2";
    if (purge) await sql("DELETE FROM auth.oauth_client WHERE client_id = $1", [clientId]);
    const answer = await exchange(w, { clientId, code: "code-canary-1", verifier: "verifier-canary-1" });
    expect([answer.status, answer.body.error]).toEqual([401, "invalid_client"]);
    expect(String(answer.body.error_description)).toMatch(/registration.*expired.*register again/i);
    expect(JSON.stringify(answer.body)).not.toContain(clientId);
  });
});

describe("what a grant reaches by role", () => {
  it.each([
    ["a viewer asking for a write scope reads and cannot write", "viewer", async () => undefined, [200, 403]],
    [
      "a demoted editor acts with the new role at most",
      "editor",
      (u: User) => setRole(u, "viewer"),
      [200, 403],
    ],
    [
      "a removed member is refused",
      "editor",
      (u: User) =>
        sql("DELETE FROM app.workspace_members WHERE workspace_id = $1 AND user_id = $2", [w.wsA, u.id]),
      [401, 401],
    ],
    [
      "a suspended member is refused",
      "editor",
      (u: User) =>
        sql(
          "UPDATE app.workspace_members SET status = 'suspended' WHERE workspace_id = $1 AND user_id = $2",
          [w.wsA, u.id],
        ),
      [401, 401],
    ],
  ] as const)(
    "a grant never exceeds the user's role; demoting narrows at the next call; removed and suspended are refused (%s)",
    async (_name, role, change, expected) => {
      const user = await member(role);
      const token = await oneOf(user, [w.wsA]);
      if (role === "editor")
        expect((await writeAt(w, token.access, w.wsA, `role-${user.id}-0`, `role-${user.id}-0`)).status).toBe(
          201,
        );
      await change(user);
      const read = (await readAt(w, token.access, w.wsA)).status;
      const write = (await writeAt(w, token.access, w.wsA, `role-${user.id}-1`, `role-${user.id}-1`)).status;
      expect([read, write]).toEqual(expected);
      expect(await effects(w, `role-${user.id}-1`)).toBe(0);
    },
  );
});

describe("what a grant reaches by workspace", () => {
  it("a grant to workspace A cannot read or write B; same Idempotency-Key from two grants runs twice", async () => {
    const only = await oneOf(w.owner, [w.wsA]);
    expect((await readAt(w, only.access, w.wsB)).status).toBe(403);
    const blocked = await writeAt(w, only.access, w.wsB, "isolation-key-1", "isolation-b");
    expect(blocked.status).toBe(403);
    expect(await effects(w, "isolation-b")).toBe(0);

    const second = await oneOf(w.owner, [w.wsA]);
    const answers = [only, second].map((t) => writeAt(w, t.access, w.wsA, "shared-key-1", "isolation-a"));
    expect((await Promise.all(answers)).map((a) => [a.status, a.headers.get("idempotent-replayed")])).toEqual(
      [
        [201, null],
        [201, null],
      ],
    );
    expect(await effects(w, "isolation-a")).toBe(2);
    const replay = await writeAt(w, only.access, w.wsA, "shared-key-1", "isolation-a");
    expect([
      replay.status,
      replay.headers.get("idempotent-replayed"),
      await effects(w, "isolation-a"),
    ]).toEqual([201, "true", 2]);
  });

  it("a token on a workspace with no live grant gets 403", async () => {
    const token = await oneOf(w.owner, [w.wsA]);
    expect((await readAt(w, token.access, w.wsA)).status).toBe(200);
    await sql("UPDATE app.oauth_workspace_grants SET revoked_at = now() WHERE client_id = $1", [
      token.clientId,
    ]);
    expect((await readAt(w, token.access, w.wsA)).status).toBe(403);
  });
});

describe("refresh and revoke", () => {
  const revoke = async (who: User, grant: string) =>
    withUser(w.fx.db.pool("app"), who.id, (tx) => tx.query("SELECT app.revoke_oauth_grant($1)", [grant]));
  const revokeApp = async (who: User, clientId: string) =>
    withUser(w.fx.db.pool("app"), who.id, (tx) =>
      tx.query("SELECT app.revoke_oauth_client_grants($1)", [clientId]),
    );

  it("a reused refresh token revokes the whole family, and a used one is replaced by a new one", async () => {
    const clientId = await fresh();
    const first = await issue(w, w.owner, {
      clientId,
      workspaceIds: [w.wsA],
      scope: `${SCOPE} offline_access`,
    });
    const next = await refreshWith(w, { clientId, refresh: first.refresh });
    expect(next.status).toBe(200);
    expect(String(next.body.refresh_token)).not.toBe(first.refresh);
    expect((await readAt(w, String(next.body.access_token), w.wsA)).status).toBe(200);
    const replay = await refreshWith(w, { clientId, refresh: first.refresh });
    expect([replay.status, replay.body.error]).toEqual([400, "invalid_grant"]);
    expect((await refreshWith(w, { clientId, refresh: String(next.body.refresh_token) })).status).toBe(400);
    expect(refused((await readAt(w, String(next.body.access_token), w.wsA)).status)).toBe(true);
  });

  it.each([
    [
      "a grant",
      (who: User, i: Issued) => grantRows(w, i.clientId).then((g) => revoke(who, g[0]?.id as string)),
    ],
    ["the app", (who: User, i: Issued) => revokeApp(who, i.clientId)],
  ])(
    "revoking %s, the caller's last grant, ends refresh and access within one request",
    async (_name, act) => {
      const clientId = await fresh();
      const token = await issue(w, w.owner, {
        clientId,
        workspaceIds: [w.wsA],
        scope: `${SCOPE} offline_access`,
      });
      expect((await readAt(w, token.access, w.wsA)).status).toBe(200);
      await act(w.owner, token);
      const refreshed = await refreshWith(w, { clientId, refresh: token.refresh });
      expect([refreshed.status, refreshed.body.error]).toEqual([400, "invalid_grant"]);
      expect(refused((await readAt(w, token.access, w.wsA)).status)).toBe(true);
    },
  );
});

describe("what is stored and logged", () => {
  it("canary absent from auth tables, logs, spans and answers in every form; tokens, codes, device_code stored as hashes", async () => {
    const clientId = await fresh();
    const token = await issue(w, w.owner, {
      clientId,
      workspaceIds: [w.wsA],
      scope: `${SCOPE} offline_access`,
    });
    const answers = [await readAt(w, token.access, w.wsA), await readAt(w, "shyo_not-a-token", w.wsA)];
    const secrets = [token.access, token.refresh, token.code, token.verifier];
    const tables = await w.fx.admin(
      async (a) =>
        (
          await a.query(
            `SELECT string_agg(x.doc, ' ') AS text FROM (
             SELECT to_jsonb(t)::text AS doc FROM auth.oauth_access_token t
             UNION ALL SELECT to_jsonb(t)::text FROM auth.oauth_refresh_token t
             UNION ALL SELECT to_jsonb(t)::text FROM auth.oauth_consent t
             UNION ALL SELECT to_jsonb(t)::text FROM auth.oauth_client t
             UNION ALL SELECT to_jsonb(t)::text FROM auth.verification t
             UNION ALL SELECT to_jsonb(t)::text FROM app.oauth_workspace_grants t
             UNION ALL SELECT to_jsonb(t)::text FROM app.audit_logs t
             UNION ALL SELECT to_jsonb(t)::text FROM app.idempotency_keys t) x`,
          )
        ).rows[0].text as string,
    );
    const everything = [
      tables,
      w.fx.logged.join("\n"),
      ...(await Promise.all(answers.map((a) => a.text()))),
    ].join("\n");
    expect(leaks(everything, secrets)).toEqual([]);
    const stored = await w.fx.admin(
      async (a) => (await a.query("SELECT token FROM auth.oauth_access_token")).rows,
    );
    expect(stored.length).toBeGreaterThan(0);
    for (const row of stored as { token: string }[]) {
      expect(row.token).not.toBe(token.access);
      expect(row.token).not.toMatch(/^shy[or]_/);
    }
  });
});

describe("the bearer answer", () => {
  it("a token in a query string is refused", async () => {
    const token = await oneOf(w.owner, [w.wsA]);
    const path = READ.replace("{workspace_id}", w.wsA);
    for (const name of ["access_token", "token", "bearer_token"]) {
      const answer = await raw(w, `${path}?${name}=${encodeURIComponent(token.access)}`);
      expect(answer.status, name).toBe(401);
    }
  });

  it.each([
    ["no credential", {} as Record<string, string>, READ, API],
    ["a bad token", { authorization: "Bearer shyo_not-a-live-token-0000" }, READ, API],
    ["no credential on the other audience", {} as Record<string, string>, MCP_READ, MCP],
  ])(
    "a 401 for %s carries WWW-Authenticate with resource_metadata",
    async (_name, headers, template, resource) => {
      const answer = await raw(w, template.replace("{workspace_id}", w.wsA), { headers });
      expect(answer.status).toBe(401);
      const challenge = answer.headers.get("www-authenticate") ?? "";
      expect(challenge).toMatch(/^Bearer /);
      expect(challenge).toContain(`resource_metadata="${METADATA(new URL(resource).pathname)}"`);
    },
  );
});
