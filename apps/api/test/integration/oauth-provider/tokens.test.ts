import { withUser } from "@shoutory/db/context/scope";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leaks } from "../../support/canary.js";
import {
  CLI,
  fromAddress,
  login,
  lookup,
  type Peer,
  poll,
  seedCli,
  startCode,
} from "../../support/device-world.js";
import {
  API,
  bearer,
  effects,
  exchange,
  form,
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
  SAME_ORIGIN,
  seedClient,
  startOAuthWorld,
  type User,
  writeAt,
} from "../../support/oauth-world.js";
import { addWorkspaceMember, signedUser } from "../../support/tenancy.js";

let w: OAuthWorld;
beforeAll(async () => {
  w = await startOAuthWorld();
  // The authorization code flow is one more way here to reach a token of this client, for the rows about ending one.
  await seedCli(w, ["authorization_code"]);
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

describe("a token of a suspended person", () => {
  it("a token refreshed while its person is suspended opens nothing, and one refreshed otherwise opens", async () => {
    const held = await member("editor");
    const free = await member("editor");
    const lasting = async (who: User) =>
      issue(w, who, { clientId: await fresh(), workspaceIds: [w.wsA], scope: `${SCOPE} offline_access` });
    const [theirs, other] = [await lasting(held), await lasting(free)];
    // What a suspension by the instance admin writes.
    await sql('UPDATE auth."user" SET suspended_at = now() WHERE id = $1', [held.id]);
    await sql("DELETE FROM auth.session WHERE user_id = $1", [held.id]);
    const kept = await refreshWith(w, other);
    expect(kept.status).toBe(200);
    expect((await readAt(w, String(kept.body.access_token), w.wsA)).status).toBe(200);
    // A refused refresh leaves no token, which opens nothing either.
    const token = String((await refreshWith(w, theirs)).body.access_token);
    const title = `suspended-${held.id}`;
    expect(refused((await readAt(w, token, w.wsA)).status)).toBe(true);
    expect(refused((await writeAt(w, token, w.wsA, title, title)).status)).toBe(true);
    expect(await effects(w, title)).toBe(0);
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

describe("ending the tokens of one person with one app", () => {
  it("leaves the same person's other app and another person's login of that app alive", async () => {
    const [mine, theirs] = [await fresh(), await fresh()];
    const other = await member("editor");
    const scope = `${SCOPE} offline_access`;
    const login = (who: User, clientId: string) =>
      issue(w, who, { clientId, workspaceIds: [w.wsA], scope }).then((made) => ({ clientId, made }));
    const ended = await login(w.owner, mine);
    const kept = [await login(w.owner, theirs), await login(other, mine)];
    await withUser(w.fx.db.pool("app"), w.owner.id, (tx) =>
      tx.query("SELECT app.revoke_oauth_client_grants($1)", [mine]),
    );
    expect((await refreshWith(w, { clientId: mine, refresh: ended.made.refresh })).status).toBe(400);
    for (const { clientId, made } of kept)
      expect((await refreshWith(w, { clientId, refresh: made.refresh })).status).toBe(200);
  });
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

const machine = (who: User, workspaces: string[] = [w.wsA]) =>
  issue(w, who, { clientId: CLI, workspaceIds: workspaces, scope: `${SCOPE} offline_access` });
const revokeAt = (token: string, clientId = CLI, peer?: Peer) => {
  const init = form({ client_id: clientId, token, token_type_hint: "refresh_token" });
  const path = "/api/auth/oauth2/revoke";
  return peer ? w.fx.app.request(path, init, peer) : raw(w, path, init);
};
const reads = async (access: string, workspace = w.wsA) => (await readAt(w, access, workspace)).status;
const refreshes = (refresh: string) => refreshWith(w, { clientId: CLI, refresh });

describe("the command line's device code", () => {
  it("device code stored only as HMAC: the raw value and the canary are absent from tables, logs and answers, and the stored digest is no device code", async () => {
    const who = await member("editor");
    const done = await login(w, who, [w.wsA]);
    const waiting = await startCode(w);
    const seen = await lookup(w, who, waiting.userCode);
    const pending = await poll(w, waiting.deviceCode);
    const rows = await w.fx.admin(
      async (a) =>
        (await a.query("SELECT device_code, to_jsonb(t)::text AS doc FROM auth.device_code t")).rows as {
          device_code: string;
          doc: string;
        }[],
    );
    expect(rows.length).toBeGreaterThan(0);
    const everything = [
      ...rows.map((row) => row.doc),
      w.fx.logged.join("\n"),
      JSON.stringify([seen.body, pending.body]),
    ].join("\n");
    expect(leaks(everything, [done.deviceCode, waiting.deviceCode])).toEqual([]);
    for (const row of rows) {
      const presented = await poll(w, row.device_code);
      expect([presented.status, presented.body.error]).toEqual([400, "invalid_grant"]);
    }
  });
});

describe("what a revocation says besides the token", () => {
  it.each<[string, Record<string, string>, number]>([
    ["ignores a field it does not know", { extra: "1" }, 200],
    ["refuses a client_secret", { client_secret: "revoke-secret-sample-1" }, 400],
  ])("revoke %s", async (_name, over, status) => {
    const answer = await raw(
      w,
      "/api/auth/oauth2/revoke",
      form({ client_id: CLI, token: "shyr_no-such-token", ...over }),
    );
    expect(answer.status).toBe(status);
  });
});

describe("revoking a token of the command line", () => {
  it("revoke ends this refresh token and its access token on the next request; another machine's token still works; revoking the grant ends all", async () => {
    const who = await member("editor");
    const [one, two] = [await machine(who), await machine(who)];
    expect((await revokeAt(one.refresh)).status).toBe(200);
    expect(refused(await reads(one.access))).toBe(true);
    expect(await reads(two.access)).toBe(200);
    const next = await refreshes(two.refresh);
    expect(next.status).toBe(200);
    const grants = await grantRows(w, CLI);
    const mine = grants.find((grant) => grant.user_id === who.id)?.id;
    await withUser(w.fx.db.pool("app"), who.id, (tx) =>
      tx.query("SELECT app.revoke_oauth_grant($1)", [mine]),
    );
    expect(refused(await reads(String(next.body.access_token)))).toBe(true);
    expect((await refreshes(String(next.body.refresh_token))).status).toBe(400);
    expect((await refreshes(one.refresh)).status).toBe(400);
  });

  it("a machine left with a token of an ended grant is refused, and cannot end the newer login", async () => {
    const who = await member("editor");
    const old = await machine(who);
    const mine = (await grantRows(w, CLI)).find((grant) => grant.user_id === who.id)?.id;
    await withUser(w.fx.db.pool("app"), who.id, (tx) =>
      tx.query("SELECT app.revoke_oauth_grant($1)", [mine]),
    );
    const newer = await machine(who);
    expect((await refreshes(old.refresh)).status).toBe(400);
    expect(await reads(newer.access)).toBe(200);
    expect((await refreshes(newer.refresh)).status).toBe(200);
  });

  it("revoke over the limit of an address answers 429", async () => {
    const mine = fromAddress("192.0.2.51");
    for (let at = 0; at < 30; at++) {
      const first = await revokeAt("shyor_not-a-token", CLI, mine);
      expect([first.status, await first.text()]).toEqual([200, ""]);
    }
    const over = await revokeAt("shyor_not-a-token", CLI, mine);
    expect(over.status).toBe(429);
    expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("revoke refuses a client_id other than shoutory-cli, and the token stays", async () => {
    const clientId = await fresh();
    const other = await issue(w, w.owner, {
      clientId,
      workspaceIds: [w.wsA],
      scope: `${SCOPE} offline_access`,
    });
    expect([400, 401]).toContain((await revokeAt(other.refresh, clientId)).status);
    expect((await refreshWith(w, { clientId, refresh: other.refresh })).status).toBe(200);
  });
});

// A refresh that rotates while the last grant is being revoked can leave its new row behind.
describe("a token left over after the last grant ended", () => {
  it("does not come back to life with the next login", async () => {
    const who = await member("editor");
    const old = await machine(who);
    await w.fx.admin((a) =>
      a.query("UPDATE app.oauth_workspace_grants SET revoked_at = now() WHERE user_id = $1", [who.id]),
    );
    const newer = await machine(who);
    expect(refused(await reads(old.access))).toBe(true);
    expect((await refreshes(old.refresh)).status).toBe(400);
    expect((await refreshes(newer.refresh)).status).toBe(200);
  });
});

// The library reads a second revoke of one token as a theft and ends every login of the person with that client.
describe("a logout that is sent again", () => {
  const me = async (access: string) => (await raw(w, "/api/v1/me", { headers: bearer(access) })).status;
  const stillIn = async (two: Issued) => {
    expect(await me(two.access)).toBe(200);
    expect((await refreshes(two.refresh)).status).toBe(200);
  };

  it.each([
    ["after the first answer", async (token: string) => [await revokeAt(token), await revokeAt(token)]],
    ["while the first still runs", (token: string) => Promise.all([revokeAt(token), revokeAt(token)])],
  ])("sent %s, it ends that machine alone: the other answers on /me and renews", async (_when, send) => {
    const who = await member("editor");
    const [one, two] = [await machine(who), await machine(who)];
    const answers = await send(one.refresh);
    expect(await me(one.access)).toBe(401);
    await stillIn(two);
    expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
  });

  it("another app's used-up token sent as the command line's ends no login of the command line", async () => {
    const who = await member("editor");
    const mine = await machine(who);
    const clientId = await fresh();
    const scope = `${SCOPE} offline_access`;
    const other = await issue(w, who, { clientId, workspaceIds: [w.wsA], scope });
    expect((await refreshWith(w, { clientId, refresh: other.refresh })).status).toBe(200);
    const answer = await revokeAt(other.refresh);
    await stillIn(mine);
    expect(answer.status).toBe(200);
  });
});

describe("a member who leaves a workspace the command line reaches", () => {
  const remove = (workspace: string, who: User) =>
    raw(w, `/api/v1/workspaces/${workspace}/members/${who.id}`, {
      method: "DELETE",
      headers: { ...SAME_ORIGIN, cookie: w.owner.cookie },
    });

  it("a member removed through the members route from the last workspace the app reaches: the next refresh answers invalid_grant", async () => {
    const who = await member("editor");
    const token = await machine(who);
    expect((await remove(w.wsA, who)).status).toBeLessThan(300);
    const answer = await refreshes(token.refresh);
    expect([answer.status, answer.body.error]).toEqual([400, "invalid_grant"]);
  });

  it("a member who keeps another workspace refreshes and reaches only that one", async () => {
    const who = await member("editor");
    await addWorkspaceMember(w.fx, w.wsB, who.id, "editor");
    const token = await machine(who, [w.wsA, w.wsB]);
    expect((await remove(w.wsA, who)).status).toBeLessThan(300);
    const answer = await refreshes(token.refresh);
    expect(answer.status).toBe(200);
    const access = String(answer.body.access_token);
    expect(refused(await reads(access))).toBe(true);
    expect(await reads(access, w.wsB)).toBe(200);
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
