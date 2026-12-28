import { createHash, randomUUID } from "node:crypto";
import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import { approvalDb, IP, requestId } from "../support/approval-db.js";
import { plantPost } from "../support/approval-seed.js";
import {
  plantClient,
  plantMember,
  plantOrganization,
  plantOrgMember,
  plantUser,
} from "../support/clients-seed.js";
import { jobAs, plantScene, SQL, seatIn, subjectHmac } from "../support/erasure-seed.js";
import { asUser } from "../support/members-seed.js";
import { openTx, waitsForLock } from "../support/race.js";

const t = approvalDb();

const DEFINERS = [
  "grant_workspace_consent",
  "revoke_oauth_grant",
  "revoke_oauth_client_grants",
  "revoke_member_oauth_grants",
  "oauth_access",
];

describe("the OAuth grant table and its definers", () => {
  it("has row security enabled and forced, and the app role holds no direct write", async () => {
    const [table] = await t.rows(
      `SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
              has_table_privilege('shoutory_app', c.oid, 'INSERT') AS can_insert,
              has_table_privilege('shoutory_app', c.oid, 'UPDATE') AS can_update,
              has_table_privilege('shoutory_app', c.oid, 'DELETE') AS can_delete
         FROM pg_class c WHERE c.oid = to_regclass('app.oauth_workspace_grants')`,
    );
    expect(table).toEqual({
      rls: true,
      forced: true,
      can_insert: false,
      can_update: false,
      can_delete: false,
    });
  });

  it.each(DEFINERS)(
    "%s is a definer of shoutory_definer with a pinned search_path and no PUBLIC execute",
    async (name) => {
      const [fn] = await t.rows(
        `SELECT p.prosecdef AS definer, pg_get_userbyid(p.proowner) AS owner,
              coalesce(p.proconfig::text, '') AS config,
              has_function_privilege('public', p.oid, 'EXECUTE') AS public_execute
         FROM pg_proc p WHERE p.pronamespace = 'app'::regnamespace AND p.proname = $1`,
        [name],
      );
      expect(fn?.definer).toBe(true);
      expect(fn?.owner).toBe("shoutory_definer");
      expect(String(fn?.config)).toContain("search_path");
      expect(fn?.public_execute).toBe(false);
    },
  );

  it("the plugin tables of the auth schema are not readable by the app role", async () => {
    const readable = await t.rows(
      `SELECT c.relname FROM pg_class c
        WHERE c.relnamespace = 'auth'::regnamespace AND c.relkind = 'r' AND c.relname LIKE 'oauth\\_%'
          AND has_table_privilege('shoutory_app', c.oid, 'SELECT')`,
    );
    expect(readable).toEqual([]);
    const present = await t.rows(
      `SELECT count(*)::int AS n FROM pg_class WHERE relnamespace = 'auth'::regnamespace AND relname LIKE 'oauth\\_%'`,
    );
    expect(present[0]?.n).toBeGreaterThanOrEqual(5);
  });
});

interface World {
  org: string;
  wsA: string;
  wsB: string;
  member: string;
  admin: string;
  editor: string;
  stranger: string;
  orgOwner: string;
}

// One organization with two workspaces: `member` is a viewer in both, `admin` an Admin in both, `editor` an Editor in A
// only; `stranger` belongs to no workspace.
async function world(): Promise<World> {
  return t.admin(async (client: Client) => {
    const { org, owner: orgOwner } = await plantOrganization(client);
    const wsA = await plantClient(client, org, "grants-a");
    const wsB = await plantClient(client, org, "grants-b");
    const member = await plantUser(client, "grant-member");
    const admin = await plantUser(client, "grant-admin");
    const editor = await plantUser(client, "grant-editor");
    const stranger = await plantUser(client, "grant-stranger");
    for (const ws of [wsA, wsB]) {
      await plantMember(client, ws, member, "viewer");
      await plantMember(client, ws, admin, "admin");
    }
    await plantMember(client, wsA, editor, "editor");
    return { org, wsA, wsB, member, admin, editor, stranger, orgOwner };
  });
}

const sha = (text: string) => createHash("sha256").update(text).digest("base64url");
let planted = 0;
async function plantClientRow(
  scopes = ["posts:read", "posts:create", "offline_access"],
  kind = "dcr",
): Promise<string> {
  const id = `definer-client-${++planted}-${randomUUID()}`;
  await t.rows(
    `INSERT INTO auth.oauth_client (client_id, redirect_uris, scopes, token_endpoint_auth_method, registration_kind)
     VALUES ($1, '{https://client.example.test/callback}', $2, 'none', $3)`,
    [id, scopes, kind],
  );
  return id;
}
async function plantToken(client: string, user: string, token: string, over: { expired?: boolean } = {}) {
  await t.rows(
    `INSERT INTO auth.oauth_access_token (token, client_id, user_id, scopes, resources, expires_at)
     VALUES ($1, $2, $3, '{posts:read,posts:create}', '{https://app.example.test/api/v1}', $4)`,
    [sha(token), client, user, new Date(Date.now() + (over.expired ? -60_000 : 3_600_000))],
  );
}
async function plantRefresh(client: string, user: string, token: string) {
  await t.rows(
    `INSERT INTO auth.oauth_refresh_token (token, client_id, user_id, scopes, expires_at)
     VALUES ($1, $2, $3, '{posts:read}', now() + interval '1 day')`,
    [sha(token), client, user],
  );
}

const CONSENT = "SELECT app.grant_workspace_consent($1, $2, $3) AS ids";
const ACCESS = "SELECT * FROM app.oauth_access($1, $2)";
const REVOKE = "SELECT app.revoke_oauth_grant($1)";
const REVOKE_APP = "SELECT app.revoke_oauth_client_grants($1) AS ended";
const LEAVE = "SELECT app.member_remove($1, $2, $3, $4)";
const ORG_REMOVE = "SELECT app.organization_member_remove($1, $2, $3, $4)";
const liveGrants = (client: string) =>
  t.rows(
    "SELECT id, user_id, workspace_id, scopes FROM app.oauth_workspace_grants WHERE client_id = $1 AND revoked_at IS NULL ORDER BY workspace_id",
    [client],
  );
const liveGrantOf = async (client: string, user: string, ws: string) =>
  (await liveGrants(client)).find((g) => g.user_id === user && g.workspace_id === ws)?.id as string;
const tokensEnded = async (client: string): Promise<boolean> =>
  (
    await t.rows(
      `SELECT (SELECT count(*) FROM auth.oauth_refresh_token WHERE client_id = $1 AND revoked IS NULL)
            + (SELECT count(*) FROM auth.oauth_access_token WHERE client_id = $1 AND revoked IS NULL) AS live`,
      [client],
    )
  )[0]?.live === "0";

describe("grant_workspace_consent", () => {
  it("writes one live grant per chosen workspace for the caller, and a second consent only changes the scopes", async () => {
    const w = await world();
    const client = await plantClientRow();
    const first = await t.exec(asUser(w.member), CONSENT, [client, [w.wsA, w.wsB], ["posts:read"]]);
    expect(first.error).toBeUndefined();
    expect(first.rows[0]?.ids).toHaveLength(2);
    expect((await liveGrants(client)).map((g) => [g.user_id, g.workspace_id])).toEqual(
      [w.wsA, w.wsB].sort().map((ws) => [w.member, ws]),
    );
    const again = await t.exec(asUser(w.member), CONSENT, [client, [w.wsA], ["posts:read", "posts:create"]]);
    expect(again.error).toBeUndefined();
    const rows = await liveGrants(client);
    expect(rows.length).toBe(2);
    expect(rows.find((g) => g.workspace_id === w.wsA)?.scopes).toEqual(["posts:read", "posts:create"]);
  });

  it.each([
    ["a workspace the caller is not a member of", (w: World) => [w.editor, [w.wsB], ["posts:read"]]],
    [
      "one workspace of two that the caller does not hold",
      (w: World) => [w.editor, [w.wsA, w.wsB], ["posts:read"]],
    ],
    ["a caller with no membership at all", (w: World) => [w.stranger, [w.wsA], ["posts:read"]]],
    ["a scope the client did not register", (w: World) => [w.member, [w.wsA], ["webhooks:manage"]]],
    ["the same workspace twice", (w: World) => [w.member, [w.wsA, w.wsA], ["posts:read"]]],
    ["no workspace", (w: World) => [w.member, [], ["posts:read"]]],
    ["no scope", (w: World) => [w.member, [w.wsA], []]],
  ])("refuses %s and writes nothing", async (_name, make) => {
    const w = await world();
    const client = await plantClientRow();
    const [who, workspaces, scopes] = make(w) as [string, string[], string[]];
    const answer = await t.exec(asUser(who), CONSENT, [client, workspaces, scopes]);
    expect(answer.error?.code).toMatch(/^(42501|22023)$/);
    expect(await liveGrants(client)).toEqual([]);
  });

  it("refuses a service principal and an unknown client", async () => {
    const w = await world();
    const client = await plantClientRow();
    const key = {
      principalKind: "service" as const,
      serviceKind: "oauth_client" as const,
      principalId: randomUUID(),
    };
    expect((await t.exec(key, CONSENT, [client, [w.wsA], ["posts:read"]])).error?.code).toBe("42501");
    expect(
      (await t.exec(asUser(w.member), CONSENT, ["no-such-client", [w.wsA], ["posts:read"]])).error?.code,
    ).toBe("42501");
  });
});

async function granted(w: World) {
  const client = await plantClientRow();
  const token = `access-${randomUUID()}`;
  await t.exec(asUser(w.editor), CONSENT, [client, [w.wsA], ["posts:read"]]);
  await plantToken(client, w.editor, token);
  return { client, token };
}

describe("oauth_access", () => {
  it("answers ok with the grant and the scopes the token and the grant share", async () => {
    const w = await world();
    const { client, token } = await granted(w);
    const [grant] = await liveGrants(client);
    const answer = await t.exec(null, ACCESS, [sha(token), w.wsA]);
    expect(answer.error).toBeUndefined();
    expect(answer.rows[0]).toMatchObject({
      outcome: "ok",
      client_id: client,
      user_id: w.editor,
      grant_id: grant?.id,
      scopes: ["posts:read"],
      resources: ["https://app.example.test/api/v1"],
    });
  });
});

describe("oauth_access for a grant or member that changed", () => {
  it.each([
    ["a workspace with no grant", async (w: World) => w.wsB, async () => undefined, "no_grant"],
    [
      "a grant that was revoked",
      async (w: World) => w.wsA,
      async (w: World, client: string) => {
        await t.rows("UPDATE app.oauth_workspace_grants SET revoked_at = now() WHERE client_id = $1", [
          client,
        ]);
        return w;
      },
      "no_grant",
    ],
    [
      "a member who was removed",
      async (w: World) => w.wsA,
      async (w: World) => {
        await t.rows("DELETE FROM app.workspace_members WHERE workspace_id = $1 AND user_id = $2", [
          w.wsA,
          w.editor,
        ]);
      },
      "member_gone",
    ],
    [
      "a member who is suspended",
      async (w: World) => w.wsA,
      async (w: World) => {
        await t.rows(
          "UPDATE app.workspace_members SET status = 'suspended' WHERE workspace_id = $1 AND user_id = $2",
          [w.wsA, w.editor],
        );
      },
      "member_gone",
    ],
  ])("says what is wrong for %s, and never ok", async (_name, target, change, outcome) => {
    const w = await world();
    const { client, token } = await granted(w);
    await change(w, client);
    const answer = await t.exec(null, ACCESS, [sha(token), await target(w)]);
    expect(answer.rows.map((row) => row.outcome)).toEqual([outcome]);
    expect(answer.rows[0]?.scopes).toEqual(outcome === "no_grant" ? [] : ["posts:read"]);
  });
});

describe("oauth_access for a token that cannot be used", () => {
  it.each([
    [
      "an expired token",
      async (_w: World, c: string, k: string) => plantToken(c, _w.editor, k, { expired: true }),
    ],
    ["a token that was never issued", async () => undefined],
    [
      "a revoked token",
      async (w: World, c: string, k: string) => {
        await plantToken(c, w.editor, k);
        await t.rows("UPDATE auth.oauth_access_token SET revoked = now() WHERE token = $1", [sha(k)]);
      },
    ],
    [
      "a token of a disabled client",
      async (w: World, c: string, k: string) => {
        await plantToken(c, w.editor, k);
        await t.rows("UPDATE auth.oauth_client SET disabled = true WHERE client_id = $1", [c]);
      },
    ],
  ])("answers no row for %s", async (_name, plant) => {
    const w = await world();
    const client = await plantClientRow();
    await t.exec(asUser(w.editor), CONSENT, [client, [w.wsA], ["posts:read"]]);
    const token = `dead-${randomUUID()}`;
    await plant(w, client, token);
    expect((await t.exec(null, ACCESS, [sha(token), w.wsA])).rows).toEqual([]);
  });
});

describe("oauth_client_reach", () => {
  const REACH = "SELECT * FROM app.oauth_client_reach($1)";

  it("answers only the caller's own grants, never another member's of the same workspace", async () => {
    const w = await world();
    const client = await plantClientRow();
    await t.exec(asUser(w.editor), CONSENT, [client, [w.wsA], ["posts:read"]]);
    await t.exec(asUser(w.admin), CONSENT, [client, [w.wsA, w.wsB], ["posts:read"]]);
    const reached = async (who: string) => {
      const answer = await t.exec(asUser(who), REACH, [client]);
      expect(answer.error).toBeUndefined();
      return answer.rows.map((row) => row.workspace_id).toSorted();
    };
    expect(await reached(w.editor)).toEqual([w.wsA]);
    expect(await reached(w.admin)).toEqual([w.wsA, w.wsB].toSorted());
    expect(await reached(w.member)).toEqual([]);
  });
});

describe("revoking grants", () => {
  async function twoGrants(w: World) {
    const client = await plantClientRow();
    await t.exec(asUser(w.editor), CONSENT, [client, [w.wsA], ["posts:read"]]);
    await t.exec(asUser(w.admin), CONSENT, [client, [w.wsA, w.wsB], ["posts:read"]]);
    await plantToken(client, w.admin, `revoke-${randomUUID()}`);
    await plantRefresh(client, w.admin, `revoke-refresh-${randomUUID()}`);
    return client;
  }
  const grantOf = async (client: string, user: string, ws: string) =>
    (await liveGrants(client)).find((g) => g.user_id === user && g.workspace_id === ws)?.id as string;

  it("lets the grant's owner revoke it, ends the tokens only with the last live grant, and refuses anyone else", async () => {
    const w = await world();
    const client = await twoGrants(w);
    const first = await grantOf(client, w.admin, w.wsA);
    const second = await grantOf(client, w.admin, w.wsB);
    expect((await t.exec(asUser(w.editor), REVOKE, [first])).error?.code).toBe("42501");
    expect((await t.exec(asUser(w.stranger), REVOKE, [first])).error?.code).toBe("42501");
    expect((await t.exec(asUser(w.admin), REVOKE, [first])).error).toBeUndefined();
    expect(await tokensEnded(client)).toBe(false);
    expect((await t.exec(asUser(w.admin), REVOKE, [second])).error).toBeUndefined();
    expect(await tokensEnded(client)).toBe(true);
    expect((await t.exec(asUser(w.admin), REVOKE, [second])).error?.code).toBe("42501");
  });

  it("lets a holder of the developers code revoke another member's grant, and no one without it", async () => {
    const w = await world();
    const client = await plantClientRow();
    await t.exec(asUser(w.member), CONSENT, [client, [w.wsA], ["posts:read"]]);
    const grant = await grantOf(client, w.member, w.wsA);
    expect((await t.exec(asUser(w.editor), REVOKE, [grant])).error?.code).toBe("42501");
    expect((await t.exec(asUser(w.admin), REVOKE, [grant])).error).toBeUndefined();
    expect(await liveGrants(client)).toEqual([]);
  });

  it("revokes every grant the caller gave an app across workspaces and none of another member's", async () => {
    const w = await world();
    const client = await twoGrants(w);
    const answer = await t.exec(asUser(w.admin), REVOKE_APP, [client]);
    expect(answer.rows[0]?.ended).toBe(2);
    expect((await liveGrants(client)).map((g) => g.user_id)).toEqual([w.editor]);
    expect(await tokensEnded(client)).toBe(true);
  });
});

const AUDIT = `SELECT workspace_id, actor_kind, actor_ref, action, resource_kind, resource_id, request_id, metadata
               FROM app.audit_logs WHERE organization_id = $1 AND action LIKE 'oauth.%' ORDER BY id`;
const WITH_AUDIT = "SELECT app.grant_workspace_consent($1, $2, $3, $4, $5)";
const REVOKE_AUDITED = "SELECT app.revoke_oauth_grant($1, $2, $3)";
const REVOKE_APP_AUDITED = "SELECT app.revoke_oauth_client_grants($1, $2, $3)";

describe("the audit rows of grants", () => {
  it("writes one oauth.grant_created row per workspace with the actor, the client and the scopes", async () => {
    const w = await world();
    const client = await plantClientRow();
    const request = requestId();
    const made = await t.exec(asUser(w.member), WITH_AUDIT, [
      client,
      [w.wsA, w.wsB],
      ["posts:read"],
      request,
      IP,
    ]);
    expect(made.error).toBeUndefined();
    const rows = await t.rows(AUDIT, [w.org]);
    const grants = await liveGrants(client);
    expect(rows).toEqual(
      [w.wsA, w.wsB].sort().map((ws) => ({
        workspace_id: ws,
        actor_kind: "user",
        actor_ref: w.member,
        action: "oauth.grant_created",
        resource_kind: "oauth_grant",
        resource_id: grants.find((g) => g.workspace_id === ws)?.id,
        request_id: request,
        metadata: { client_id: client, scopes: ["posts:read"] },
      })),
    );
  });

  it("writes oauth.grant_revoked for a revoked grant, and for each grant of a revoked app", async () => {
    const w = await world();
    const client = await plantClientRow();
    await t.exec(asUser(w.member), CONSENT, [client, [w.wsA, w.wsB], ["posts:read"]]);
    const [first, second] = await liveGrants(client);
    const request = requestId();
    await t.exec(asUser(w.admin), REVOKE_AUDITED, [first?.id, request, IP]);
    await t.exec(asUser(w.member), REVOKE_APP_AUDITED, [client, request, IP]);
    const revoked = (await t.rows(AUDIT, [w.org])).filter((r) => r.action === "oauth.grant_revoked");
    expect(revoked.map((r) => [r.actor_ref, r.resource_id, r.request_id, r.metadata])).toEqual([
      [w.admin, first?.id, request, { client_id: client }],
      [w.member, second?.id, request, { client_id: client }],
    ]);
  });
});

describe("removing the consenting member", () => {
  it("revokes the grants of a workspace the member leaves and keeps the others", async () => {
    const w = await world();
    const client = await plantClientRow();
    await t.exec(asUser(w.admin), CONSENT, [client, [w.wsA, w.wsB], ["posts:read"]]);
    const left = await t.exec(asUser(w.admin), LEAVE, [w.wsB, w.admin, requestId(), IP]);
    expect(left.error).toBeUndefined();
    expect((await liveGrants(client)).map((g) => g.workspace_id)).toEqual([w.wsA]);
  });

  it("revokes every grant of a member removed from the organization, ends their tokens, and a re-added member starts with none", async () => {
    const w = await world();
    await t.admin(async (c) => {
      await plantOrgMember(c, w.org, w.admin, "member");
    });
    const client = await plantClientRow();
    await t.exec(asUser(w.admin), CONSENT, [client, [w.wsA, w.wsB], ["posts:read"]]);
    await plantToken(client, w.admin, `org-${randomUUID()}`);
    const gone = await t.exec(asUser(w.orgOwner), ORG_REMOVE, [w.org, w.admin, requestId(), IP]);
    expect(gone.error).toBeUndefined();
    expect(await liveGrants(client)).toEqual([]);
    expect(await tokensEnded(client)).toBe(true);
    await t.admin((c) => plantMember(c, w.wsA, w.admin, "admin"));
    expect(await liveGrants(client)).toEqual([]);
  });

  it("revokes every grant of an erased member in the erasure transaction", async () => {
    const s = await t.admin((client) => plantScene(client, "oauth-grants-erasure"));
    const client = await plantClientRow();
    await t.exec(asUser(s.admin), CONSENT, [client, [s.ws], ["posts:read"]]);
    await plantRefresh(client, s.admin, `erase-${randomUUID()}`);
    const asked = await t.exec(seatIn(s, s.admin), SQL.requestErasure, [
      "user",
      s.admin,
      s.ws,
      requestId(),
      IP,
      subjectHmac(s.admin),
    ]);
    expect(asked.error).toBeUndefined();
    const applied = await t.exec(
      jobAs("erasure"),
      SQL.applyErasure,
      [asked.rows[0]?.id, new Date()],
      "worker",
    );
    expect(applied.error).toBeUndefined();
    expect(await liveGrants(client)).toEqual([]);
    expect(await tokensEnded(client)).toBe(true);
  });
});

describe("a grant as a principal of the access definers", () => {
  it("reaches only the workspace of its grant, narrowed by the member's live role, and one grant is one idempotency principal", async () => {
    const w = await world();
    const client = await plantClientRow();
    await t.exec(asUser(w.editor), CONSENT, [client, [w.wsA], ["posts:read"]]);
    const [grant] = await liveGrants(client);
    const seat = {
      principalKind: "service" as const,
      serviceKind: "oauth_client" as const,
      principalId: grant?.id as string,
    };
    const reach = await t.exec(seat, "SELECT workspace_id, role_key FROM app.resolve_workspace_access()");
    expect(reach.rows).toEqual([{ workspace_id: w.wsA, role_key: "editor" }]);
    const one = await t.exec(seat, "SELECT workspace_id FROM app.resolve_workspace_access_one($1)", [w.wsB]);
    expect(one.rows).toEqual([]);
    await t.rows(
      "UPDATE app.workspace_members SET role_id = (SELECT id FROM app.roles WHERE workspace_id IS NULL AND key = 'viewer') WHERE workspace_id = $1 AND user_id = $2",
      [w.wsA, w.editor],
    );
    const demoted = await t.exec(seat, "SELECT role_key FROM app.resolve_workspace_access_one($1)", [w.wsA]);
    expect(demoted.rows).toEqual([{ role_key: "viewer" }]);
    const started = await t.exec(seat, "SELECT outcome FROM app.idem_begin($1, 'grant-key-1', $2)", [
      w.wsA,
      createHash("sha256").update("one").digest(),
    ]);
    expect(started.rows).toEqual([{ outcome: "started" }]);
    await t.rows("UPDATE app.oauth_workspace_grants SET revoked_at = now() WHERE id = $1", [grant?.id]);
    const refused = await t.exec(seat, "SELECT outcome FROM app.idem_begin($1, 'grant-key-2', $2)", [
      w.wsA,
      createHash("sha256").update("two").digest(),
    ]);
    expect(refused.error?.code).toBe("42501");
  });
});

describe("grant writers racing each other", () => {
  // A consent that waits for an audit head must already hold every grant row it will write: a writer that took a head
  // first and a grant row later is what a second writer, holding that row and wanting that head, deadlocks with.
  it("a consent for two workspaces holds both grant rows before it waits for any audit head", async () => {
    const w = await world();
    const [low, high] = [w.wsA, w.wsB].sort() as [string, string];
    const client = await plantClientRow();
    const other = await plantClientRow();
    await t.exec(asUser(w.member), CONSENT, [client, [low, high], ["posts:read"]]);
    await t.exec(asUser(w.member), CONSENT, [other, [low], ["posts:read"]]);
    const side = await liveGrantOf(other, w.member, low);
    const [holder, consent] = await Promise.all(
      [w.admin, w.member].map((who) => openTx(t.pool("app"), asUser(who))),
    );
    if (!(holder && consent)) throw new Error("no connection");
    const consentPid = (await consent.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
    try {
      await holder.query(REVOKE_AUDITED, [side, requestId(), IP]);
      const consenting = consent
        .query(WITH_AUDIT, [client, [low, high], ["posts:read"], requestId(), IP])
        .then(() => undefined);
      await waitsForLock(t.rows, consentPid, 5_000);
      const probe = await t
        .rows(
          "SELECT id FROM app.oauth_workspace_grants WHERE client_id = $1 AND workspace_id = $2 FOR UPDATE NOWAIT",
          [client, high],
        )
        .then(
          () => "free",
          (error: { code?: string }) => error.code,
        );
      expect(probe).toBe("55P03");
      await holder.query("COMMIT");
      await consenting;
    } finally {
      for (const c of [holder, consent]) {
        await c.query("ROLLBACK");
        c.release();
      }
    }
  });
});

describe("the audit rows of a removed member's grants", () => {
  const revokedRows = async (org: string) =>
    (await t.rows(AUDIT, [org])).filter((row) => row.action === "oauth.grant_revoked");

  it("a workspace removal and an organization removal each write one row per revoked grant", async () => {
    const w = await world();
    await t.admin((c) => plantOrgMember(c, w.org, w.admin, "member"));
    const client = await plantClientRow();
    await t.exec(asUser(w.admin), CONSENT, [client, [w.wsA, w.wsB], ["posts:read"]]);
    await t.exec(asUser(w.admin), LEAVE, [w.wsB, w.admin, requestId(), IP]);
    expect((await revokedRows(w.org)).map((r) => [r.workspace_id, r.actor_ref, r.metadata])).toEqual([
      [w.wsB, w.admin, { client_id: client }],
    ]);
    const other = await plantClientRow();
    await t.exec(asUser(w.admin), CONSENT, [other, [w.wsA], ["posts:read"]]);
    const gone = await t.exec(asUser(w.orgOwner), ORG_REMOVE, [w.org, w.admin, requestId(), IP]);
    expect(gone.error).toBeUndefined();
    expect((await revokedRows(w.org)).map((r) => r.workspace_id)).toEqual([w.wsB, w.wsA, w.wsA]);
  });

  it("an erasure writes no oauth row and leaves no personal id behind", async () => {
    const s = await t.admin((client) => plantScene(client, "oauth-grants-erasure-audit"));
    const client = await plantClientRow();
    await t.exec(asUser(s.admin), CONSENT, [client, [s.ws], ["posts:read"]]);
    const asked = await t.exec(seatIn(s, s.admin), SQL.requestErasure, [
      "user",
      s.admin,
      s.ws,
      requestId(),
      IP,
      subjectHmac(s.admin),
    ]);
    await t.exec(jobAs("erasure"), SQL.applyErasure, [asked.rows[0]?.id, new Date()], "worker");
    const rows = await t.rows(
      "SELECT action FROM app.audit_logs WHERE action = 'oauth.grant_revoked' AND actor_ref = $1",
      [s.admin],
    );
    expect(rows).toEqual([]);
  });
});

describe("the person behind a grant whose app is deleted", () => {
  it("is still known", async () => {
    const w = await world();
    const client = await plantClientRow();
    await t.exec(asUser(w.member), CONSENT, [client, [w.wsA], ["posts:read"]]);
    const grant = await liveGrantOf(client, w.member, w.wsA);
    await t.rows("DELETE FROM auth.oauth_client WHERE client_id = $1", [client]);
    expect(await t.rows("SELECT id FROM app.oauth_workspace_grants WHERE id = $1", [grant])).toEqual([]);
    const [behind] = await t.rows("SELECT app.acting_user($1) AS person", [grant]);
    expect(behind?.person).toBe(w.member);
  });
});

// The record that outlives a key or a grant: a definer's to write and to read.
describe("who may read the record of the person behind an agent", () => {
  it.each([
    ["a member of another workspace", (w: World) => asUser(w.stranger)],
    ["the person it names", (w: World) => asUser(w.member)],
  ])("%s reads nothing from it", async (_who, ctx) => {
    const w = await world();
    const client = await plantClientRow();
    await t.exec(asUser(w.member), CONSENT, [client, [w.wsA], ["posts:read"]]);
    const written = await t.rows("SELECT user_id FROM app.agent_people WHERE workspace_id = $1", [w.wsA]);
    expect(written).toEqual([{ user_id: w.member }]);
    const read = await t.exec(ctx(w), "SELECT * FROM app.agent_people");
    expect(read.error?.code).toBe("42501");
  });
});

describe("revoking a grant closes what its agent still has open", () => {
  it("withdraws the open request of the grant's policy and keeps the history", async () => {
    const w = await world();
    const client = await plantClientRow();
    await t.exec(asUser(w.member), CONSENT, [client, [w.wsA], ["posts:read"]]);
    const grant = await liveGrantOf(client, w.member, w.wsA);
    const request = await t.admin(async (c) => {
      const policy = (await c.query("SELECT id FROM app.agent_policies WHERE oauth_grant_id = $1", [grant]))
        .rows[0].id as string;
      const { post, version, variants } = await plantPost(c, w.wsA, { author: w.member });
      await c.query("UPDATE app.post_variants SET sent_by_agent = $2 WHERE id = $1", [variants[0], grant]);
      return (
        await c.query(
          `INSERT INTO app.approval_requests (workspace_id, post_id, version_id, kind, policy_id, agent_policy_id,
             policy_version, step_plan, variant_fingerprints, requested_by)
           VALUES ($1, $2, $3, 'budget', NULL, $4, 1, '[{"step_no":1,"kind":"owner_or_admin","min_approvals":1}]'::jsonb,
             jsonb_build_object($6::text, 'f'), $5) RETURNING id`,
          [w.wsA, post, version, policy, grant, variants[0]],
        )
      ).rows[0].id as string;
    });
    expect((await t.exec(asUser(w.member), REVOKE_AUDITED, [grant, requestId(), IP])).error).toBeUndefined();
    expect(
      await t.rows("SELECT state, closed_reason FROM app.approval_requests WHERE id = $1", [request]),
    ).toEqual([{ state: "withdrawn", closed_reason: "agent_revoked" }]);
  });
});

describe("who reads the grant rows directly", () => {
  it("a viewer reads only their own grants and a holder of the developers code reads the workspace's", async () => {
    const w = await world();
    const client = await plantClientRow();
    await t.exec(asUser(w.member), CONSENT, [client, [w.wsA], ["posts:read"]]);
    await t.exec(asUser(w.editor), CONSENT, [client, [w.wsA], ["posts:read"]]);
    const read = (who: string) =>
      t.exec(
        { principalKind: "user", principalId: who, workspaceIds: [w.wsA] },
        "SELECT user_id FROM app.oauth_workspace_grants WHERE client_id = $1 ORDER BY user_id",
        [client],
      );
    const mine = await read(w.member);
    expect(mine.error?.message).toBeUndefined();
    expect(mine.rows).toEqual([{ user_id: w.member }]);
    const managed = await read(w.admin);
    expect(managed.error?.message).toBeUndefined();
    expect(managed.rows.map((r) => r.user_id)).toEqual([w.member, w.editor].sort());
  });
});

describe("the retention purge of grants and tokens", () => {
  const purge = (klass: string) => t.pool("worker").query("SELECT * FROM app.purge_expired($1)", [klass]);
  const left = async (table: string, client: string) =>
    Number((await t.rows(`SELECT count(*) AS n FROM ${table} WHERE client_id = $1`, [client]))[0]?.n);

  it("removes a grant revoked over 90 days ago and keeps a recent revoke and a live grant", async () => {
    const w = await world();
    const client = await plantClientRow();
    await t.exec(asUser(w.member), CONSENT, [client, [w.wsA, w.wsB], ["posts:read"]]);
    await t.exec(asUser(w.admin), CONSENT, [client, [w.wsA], ["posts:read"]]);
    await t.rows(
      `UPDATE app.oauth_workspace_grants SET revoked_at = now() - interval '100 days'
        WHERE client_id = $1 AND user_id = $2 AND workspace_id = $3`,
      [client, w.member, w.wsA],
    );
    await t.rows(
      `UPDATE app.oauth_workspace_grants SET revoked_at = now() - interval '1 day'
        WHERE client_id = $1 AND user_id = $2 AND workspace_id = $3`,
      [client, w.member, w.wsB],
    );
    await purge("app.oauth_workspace_grants");
    expect(await left("app.oauth_workspace_grants", client)).toBe(2);
    expect(await liveGrants(client)).toHaveLength(1);
  });

  it.each([
    ["auth.oauth_access_token", "access"],
    ["auth.oauth_refresh_token", "refresh"],
  ])(
    "removes %s rows that expired over 7 days ago and keeps newer and unexpired ones",
    async (table, kind) => {
      const w = await world();
      const client = await plantClientRow();
      const insert = (days: number) =>
        kind === "access"
          ? t.rows(
              `INSERT INTO auth.oauth_access_token (token, client_id, user_id, scopes, resources, expires_at)
             VALUES ($1, $2, $3, '{posts:read}', '{https://app.example.test/api/v1}', now() - make_interval(days => $4))`,
              [sha(randomUUID()), client, w.member, days],
            )
          : t.rows(
              `INSERT INTO auth.oauth_refresh_token (token, client_id, user_id, scopes, expires_at)
             VALUES ($1, $2, $3, '{posts:read}', now() - make_interval(days => $4))`,
              [sha(randomUUID()), client, w.member, days],
            );
      for (const days of [10, 1, -1]) await insert(days);
      await purge(table);
      expect(await left(table, client)).toBe(2);
    },
  );
});

const purgeClients = async () => {
  for (const cls of ["auth.oauth_client_never_granted", "auth.oauth_client_ended"])
    await t.pool("worker").query("SELECT * FROM app.purge_expired($1)", [cls]);
};
const exists = async (client: string) =>
  (await t.rows("SELECT 1 FROM auth.oauth_client WHERE client_id = $1", [client])).length === 1;
const aged = async (kind: string, days: number) => {
  const client = await plantClientRow(undefined, kind);
  await t.rows(
    "UPDATE auth.oauth_client SET created_at = now() - make_interval(days => $2) WHERE client_id = $1",
    [client, days],
  );
  return client;
};
// A client that received a grant, then lost it `days` ago.
const endedAgo = async (w: Awaited<ReturnType<typeof world>>, kind: string, days: number) => {
  const client = await aged(kind, days + 40);
  await t.exec(asUser(w.member), CONSENT, [client, [w.wsA], ["posts:read"]]);
  await t.rows(
    "UPDATE app.oauth_workspace_grants SET revoked_at = now() - make_interval(days => $2) WHERE client_id = $1",
    [client, days],
  );
  return client;
};

describe("the retention purge of clients that registered themselves", () => {
  it.each([
    ["dcr", 8, false],
    ["cimd", 8, false],
    ["dcr", 6, true],
    ["cimd", 6, true],
    ["manual", 90, true],
    ["k08", 90, true],
  ])("a %s client that never received a grant and is %s days old is kept: %s", async (kind, days, kept) => {
    const client = await aged(kind, days);
    await purgeClients();
    expect(await exists(client)).toBe(kept);
  });

  it.each([
    ["dcr", 31, false],
    ["cimd", 31, false],
    ["dcr", 29, true],
    ["cimd", 29, true],
  ])("a %s client whose grants ended %s days ago is kept: %s", async (kind, days, kept) => {
    const w = await world();
    const client = await endedAgo(w, kind, days);
    await purgeClients();
    expect(await exists(client)).toBe(kept);
  });

  it("never removes a client with a live grant, however old, and never a K-08 app that held a grant", async () => {
    const w = await world();
    const live = await aged("cimd", 400);
    const withRevokedThirdParty = await endedAgo(w, "k08", 90);
    await t.exec(asUser(w.member), CONSENT, [live, [w.wsA], ["posts:read"]]);
    await purgeClients();
    expect([await exists(live), await exists(withRevokedThirdParty)]).toEqual([true, true]);
    expect(await liveGrants(live)).toHaveLength(1);
  });

  it("removes the revoked grants of a client it removes", async () => {
    const w = await world();
    const client = await endedAgo(w, "dcr", 31);
    await purgeClients();
    expect(
      (await t.rows("SELECT 1 FROM app.oauth_workspace_grants WHERE client_id = $1", [client])).length,
    ).toBe(0);
  });
});

describe("the last-used stamp of a grant", () => {
  it("moves when the stamp is older than a minute and holds when it is fresh", async () => {
    const w = await world();
    const { client, token } = await granted(w);
    const stamp = async () =>
      (await t.rows("SELECT last_used_at FROM app.oauth_workspace_grants WHERE client_id = $1", [client]))[0]
        ?.last_used_at as Date | null;
    await t.exec(null, ACCESS, [sha(token), w.wsA]);
    const first = await stamp();
    expect(first).not.toBeNull();
    await t.exec(null, ACCESS, [sha(token), w.wsA]);
    expect(await stamp()).toEqual(first);
    await t.rows(
      "UPDATE app.oauth_workspace_grants SET last_used_at = now() - interval '2 minutes' WHERE client_id = $1",
      [client],
    );
    await t.exec(null, ACCESS, [sha(token), w.wsA]);
    const moved = await stamp();
    expect((moved as Date).getTime()).toBeGreaterThan(Date.now() - 60_000);
  });
});

describe("the policy a new grant starts with", () => {
  const policyOf = (grant: string) =>
    t.rows("SELECT mode, daily_post_cap, allowed_kinds FROM app.agent_policies WHERE oauth_grant_id = $1", [
      grant,
    ]);

  it("writes one bounded policy per grant, and a second consent keeps a changed policy as it is", async () => {
    const w = await world();
    const client = await plantClientRow();
    const first = await t.exec(asUser(w.member), CONSENT, [client, [w.wsA, w.wsB], ["posts:read"]]);
    const [grant = ""] = (first.rows[0]?.ids ?? []) as string[];
    expect(await policyOf(grant)).toEqual([
      { mode: "bounded", daily_post_cap: 3, allowed_kinds: ["create_draft", "schedule"] },
    ]);
    await t.rows(
      "UPDATE app.agent_policies SET mode = 'supervised', daily_post_cap = 9 WHERE oauth_grant_id = $1",
      [grant],
    );
    const again = await t.exec(asUser(w.member), CONSENT, [
      client,
      [w.wsA, w.wsB],
      ["posts:read", "posts:create"],
    ]);
    expect(again.error).toBeUndefined();
    expect(await policyOf(grant)).toMatchObject([{ mode: "supervised", daily_post_cap: 9 }]);
  });
});
