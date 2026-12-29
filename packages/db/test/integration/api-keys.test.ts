import { createHmac, randomBytes, randomUUID } from "node:crypto";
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
import { plantHolderOf } from "../support/custom-roles-seed.js";
import { GRACE_DAYS, jobAs, later, plantScene, SQL, seatIn, subjectHmac } from "../support/erasure-seed.js";
import { asUser } from "../support/members-seed.js";

const t = approvalDb();

const CREATE = `SELECT app.create_api_key(organization_id => $1, name => $2, scopes => $3, permissions => $4,
  workspace_ids => $5, expires_at => $6, never_expires_reason => $7, public_id => $8, secret_hmac => $9,
  request_id => $10, ip_hmac => $11) AS id`;
const REVOKE = "SELECT app.revoke_api_key($1, $2, $3)";
const REASSIGN = "SELECT app.reassign_api_key($1, $2, $3, $4)";
const LOOKUP = "SELECT * FROM app.lookup_api_key($1, $2)";
const REACH =
  "SELECT workspace_id, role_key, permissions FROM app.resolve_workspace_access() ORDER BY workspace_id";
const LEAVE = "SELECT app.member_remove($1, $2, $3, $4)";
const ORG_REMOVE = "SELECT app.organization_member_remove($1, $2, $3, $4)";

const hmacOf = (secret: string): Buffer =>
  createHmac("sha256", "api-key-test-pepper").update(secret).digest();
const publicId = (): string => randomBytes(10).toString("hex").slice(0, 16).toUpperCase();
const asKey = (key: string) => ({
  principalKind: "service" as const,
  serviceKind: "api_key" as const,
  principalId: key,
});

interface World {
  org: string;
  wsA: string;
  wsB: string;
  admin: string;
  editor: string;
  orgOwner: string;
  ownerA: string;
}

// One organization with two workspaces. The Admin and the Editor belong to both; each workspace keeps its own stored
// Owner, and the organization has an Owner of its own.
async function world(): Promise<World> {
  return t.admin(async (client: Client) => {
    const { org, owner: orgOwner } = await plantOrganization(client);
    const wsA = await plantClient(client, org, "keys-a");
    const wsB = await plantClient(client, org, "keys-b");
    const admin = await plantUser(client, "key-admin");
    const editor = await plantUser(client, "key-editor");
    for (const ws of [wsA, wsB]) {
      await plantMember(client, ws, admin, "admin");
      await plantMember(client, ws, editor, "editor");
    }
    const ownerA = (
      await client.query<{ user_id: string }>(
        `SELECT m.user_id FROM app.workspace_members m JOIN app.roles r ON r.id = m.role_id
         WHERE m.workspace_id = $1 AND r.key = 'owner' AND r.workspace_id IS NULL`,
        [wsA],
      )
    ).rows[0]?.user_id as string;
    return { org, wsA, wsB, admin, editor, orgOwner, ownerA };
  });
}

interface Mint {
  by: string;
  name: string;
  scopes: string[];
  permissions: string[];
  workspaces: string[];
  expiresAt: Date | null;
  reason: string | null;
  secret: string;
}
function minted(w: World, over: Partial<Mint> = {}): Mint {
  return {
    by: w.admin,
    name: "key for tests",
    scopes: ["posts:read"],
    permissions: ["posts.view"],
    workspaces: [w.wsA, w.wsB],
    expiresAt: null,
    reason: null,
    secret: randomBytes(32).toString("base64url"),
    ...over,
  };
}
const create = (w: World, m: Mint) =>
  t.exec(asUser(m.by), CREATE, [
    w.org,
    m.name,
    m.scopes,
    m.permissions,
    m.workspaces,
    m.expiresAt,
    m.reason,
    publicId(),
    hmacOf(m.secret),
    requestId(),
    IP,
  ]);
async function mint(
  w: World,
  over: Partial<Mint> = {},
): Promise<{ id: string; secret: string; pub: string }> {
  const m = minted(w, over);
  const pub = publicId();
  const answer = await t.exec(asUser(m.by), CREATE, [
    w.org,
    m.name,
    m.scopes,
    m.permissions,
    m.workspaces,
    m.expiresAt,
    m.reason,
    pub,
    hmacOf(m.secret),
    requestId(),
    IP,
  ]);
  expect(answer.error).toBeUndefined();
  return { id: answer.rows[0]?.id as string, secret: m.secret, pub };
}
const reach = async (key: string) => (await t.exec(asKey(key), REACH)).rows;
const reached = async (key: string) => (await reach(key)).map((row) => row.workspace_id).sort();
const keyRow = async (id: string) =>
  (await t.rows("SELECT * FROM app.api_keys WHERE id = $1", [id]))[0] as Record<string, unknown>;

describe("creating a key", () => {
  it("stores the HMAC bytes and a default expiry of 90 days, shows the secret to no column, and audits once per reached workspace", async () => {
    const w = await world();
    const { id, secret } = await mint(w);
    const row = await keyRow(id);
    expect(Buffer.isBuffer(row.secret_hmac)).toBe(true);
    const days = (new Date(row.expires_at as string).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(89.9);
    expect(days).toBeLessThan(90.1);
    const every = await t.rows(
      `SELECT (SELECT string_agg(k::text, ' ') FROM app.api_keys k) || (SELECT string_agg(a::text, ' ') FROM app.audit_logs a)
         || (SELECT string_agg(x::text, ' ') FROM app.api_key_workspaces x) AS text`,
    );
    const text = String(every[0]?.text);
    for (const form of [
      secret,
      Buffer.from(secret).toString("hex"),
      Buffer.from(secret).toString("base64"),
    ]) {
      expect(text).not.toContain(form);
    }
    const audit = await t.rows(
      "SELECT workspace_id, actor_ref FROM app.audit_logs WHERE action = 'api_key.created' AND resource_id = $1 ORDER BY workspace_id",
      [id],
    );
    expect(audit.map((a) => a.workspace_id)).toEqual([w.wsA, w.wsB].sort());
    expect(new Set(audit.map((a) => a.actor_ref))).toEqual(new Set([w.admin]));
  });

  it("allows no expiry only with a typed reason, and refuses both missing at the table", async () => {
    const w = await world();
    const { id } = await mint(w, { reason: "a build server that is rotated by hand" });
    expect((await keyRow(id)).expires_at).toBeNull();
    const direct = await t.exec(
      null,
      `INSERT INTO app.api_keys (organization_id, public_id, secret_hmac, name, scopes, created_by_actor_ref)
       VALUES ($1, $2, $3, 'direct', '{posts:read}', $4)`,
      [w.org, publicId(), hmacOf("direct"), w.admin],
    );
    expect(direct.error).toBeDefined();
  });
});

describe("what the app role can read of a key", () => {
  it("holds SELECT on every column except the secret HMAC and its pepper's name, so a read of the secret or of every column is refused", async () => {
    const grants = await t.rows(
      `SELECT a.attname AS name, has_column_privilege('shoutory_app', 'app.api_keys', a.attname, 'SELECT') AS can
         FROM pg_attribute AS a
        WHERE a.attrelid = 'app.api_keys'::regclass AND a.attnum > 0 AND NOT a.attisdropped`,
    );
    expect(grants.length).toBeGreaterThan(10);
    expect(grants.filter((g) => !g.can).map((g) => g.name)).toEqual(["secret_hmac", "pepper_version"]);
    for (const sql of ["SELECT secret_hmac FROM app.api_keys", "SELECT * FROM app.api_keys"]) {
      expect((await t.exec(null, sql)).error?.code).toBe("42501");
    }
  });
});

describe("creating a key above the creator", () => {
  it("refuses a Manage channels scope to a creator who holds only the developers code", async () => {
    const w = await world();
    const holder = await t.admin((client) =>
      plantHolderOf(client, w.wsA, ["posts.view", "developers.manage"]),
    );
    const before = (
      await t.rows("SELECT count(*)::int AS n FROM app.api_keys WHERE organization_id = $1", [w.org])
    )[0]?.n;
    const answer = await create(
      w,
      minted(w, {
        by: holder.id,
        workspaces: [w.wsA],
        scopes: ["channels:manage"],
        permissions: ["channels.manage", "channels.view"],
      }),
    );
    expect(answer.error?.code).toBe("42501");
    const after = (
      await t.rows("SELECT count(*)::int AS n FROM app.api_keys WHERE organization_id = $1", [w.org])
    )[0]?.n;
    expect(after).toBe(before);
  });

  it.each([
    ["a creator without the developers code (an Editor)", (w: World) => minted(w, { by: w.editor })],
    [
      "a code the Admin role never holds",
      (w: World) => minted(w, { scopes: ["posts:read"], permissions: ["posts.view", "sso.manage"] }),
    ],
    [
      "posts:delete asked by a creator who is neither Owner nor Admin",
      (w: World) => minted(w, { scopes: ["posts:delete"], permissions: ["posts.edit"], by: "custom" }),
    ],
  ])("is refused for %s", async (_name, build) => {
    const w = await world();
    const m = build(w);
    if (m.by === "custom") {
      m.by = (
        await t.admin((client) =>
          plantHolderOf(client, w.wsA, ["posts.view", "posts.edit", "developers.manage"]),
        )
      ).id;
      m.workspaces = [w.wsA];
    }
    expect((await create(w, m)).error?.code).toBe("42501");
  });
});

describe("creating a key outside its bounds", () => {
  it("refuses a workspace of another organization", async () => {
    const w = await world();
    const foreign = await t.admin(async (client) => {
      const other = await plantOrganization(client);
      const ws = await plantClient(client, other.org, "keys-foreign");
      await plantMember(client, ws, w.admin, "admin");
      return ws;
    });
    expect((await create(w, minted(w, { workspaces: [w.wsA, foreign] }))).error).toBeDefined();
    expect((await t.rows("SELECT 1 FROM app.api_keys WHERE organization_id = $1", [w.org])).length).toBe(0);
  });

  const DAY = 86_400_000;
  it.each([
    ["a name of 101 characters", (m: Mint) => ({ ...m, name: "n".repeat(101) })],
    ["a reason of 501 characters", (m: Mint) => ({ ...m, reason: "r".repeat(501) })],
    ["a scope outside the catalog", (m: Mint) => ({ ...m, scopes: ["posts:everything"] })],
    ["an expiry in the past", (m: Mint) => ({ ...m, expiresAt: new Date(Date.now() - DAY) })],
    [
      "an expiry more than one year ahead",
      (m: Mint) => ({ ...m, expiresAt: new Date(Date.now() + 367 * DAY) }),
    ],
  ])("refuses %s with 54000", async (_name, change) => {
    const w = await world();
    expect((await create(w, change(minted(w)))).error?.code).toBe("54000");
  });

  it.each([
    ["more codes than the scopes ask for", ["posts:read"], ["posts.view", "posts.edit"]],
    ["fewer codes than the scopes ask for", ["posts:create"], ["posts.edit"]],
  ])("refuses %s as a malformed request with 22023", async (_name, scopes, permissions) => {
    const w = await world();
    expect((await create(w, minted(w, { scopes, permissions }))).error?.code).toBe("22023");
  });

  it("refuses an archived workspace with SH409 and stores no key", async () => {
    const w = await world();
    await t.rows("UPDATE app.workspaces SET archived_at = now() WHERE id = $1", [w.wsB]);
    const answer = await create(w, minted(w));
    expect([answer.error?.code, answer.error?.message]).toEqual([
      "SH409",
      "create_api_key: workspace_archived",
    ]);
    expect((await t.rows("SELECT 1 FROM app.api_keys WHERE organization_id = $1", [w.org])).length).toBe(0);
  });
});

describe("creating a key past the count bounds", () => {
  it("refuses 51 workspaces on one key and a 51st active key in an organization, each with 54000", async () => {
    const w = await world();
    const many = await t.admin(async (client) => {
      await client.query("BEGIN");
      const made = await client.query<{ id: string }>(
        `INSERT INTO app.workspaces (organization_id, name, slug)
         SELECT $1, 'bulk-' || n, 'bulk-' || n || '-' || gen_random_uuid() FROM generate_series(1, 51) AS n RETURNING id`,
        [w.org],
      );
      // Each workspace keeps one stored Owner, checked at commit.
      await client.query(
        `INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
         SELECT x, u.id, (SELECT id FROM app.roles WHERE workspace_id IS NULL AND key = u.role)
         FROM unnest($1::uuid[]) AS x CROSS JOIN (VALUES ($2::uuid, 'admin'), ($3::uuid, 'owner')) AS u (id, role)`,
        [made.rows.map((r) => r.id), w.admin, w.orgOwner],
      );
      await client.query("COMMIT");
      return made.rows.map((r) => r.id);
    });
    expect((await create(w, minted(w, { workspaces: many }))).error?.code).toBe("54000");
    for (let n = 0; n < 50; n += 1) await mint(w, { workspaces: [w.wsA] });
    expect((await create(w, minted(w, { workspaces: [w.wsA] }))).error?.code).toBe("54000");
  }, 120_000);
});

describe("lookup_api_key", () => {
  it("answers an unknown public id and a wrong secret identically, and an active key with its id", async () => {
    const w = await world();
    const { id, secret, pub } = await mint(w);
    const unknown = await t.exec(null, LOOKUP, [publicId(), hmacOf(secret)]);
    const wrong = await t.exec(null, LOOKUP, [pub, hmacOf("not the secret")]);
    expect(unknown.error).toBeUndefined();
    expect(wrong).toEqual(unknown);
    expect(unknown.rows).toEqual([]);
    const right = await t.exec(null, LOOKUP, [pub, hmacOf(secret)]);
    expect(right.rows[0]).toMatchObject({ key_id: id, status: "active" });
  });

  it("bumps last_used_at at most once a minute", async () => {
    const w = await world();
    const { id, secret, pub } = await mint(w);
    const stamp = async () => (await keyRow(id)).last_used_at as Date | null;
    expect(await stamp()).toBeNull();
    await t.exec(null, LOOKUP, [pub, hmacOf(secret)]);
    const first = await stamp();
    expect(first).not.toBeNull();
    await t.exec(null, LOOKUP, [pub, hmacOf(secret)]);
    expect(await stamp()).toEqual(first);
    await t.rows("UPDATE app.api_keys SET last_used_at = now() - interval '2 minutes' WHERE id = $1", [id]);
    const old = await stamp();
    await t.exec(null, LOOKUP, [pub, hmacOf(secret)]);
    expect((await stamp())?.getTime()).toBeGreaterThan((old as Date).getTime());
  });

  it("reports revoked and expired only after the HMAC matched, and a removed or suspended creator as inactive", async () => {
    const w = await world();
    const dead = await mint(w);
    await t.rows("UPDATE app.api_keys SET revoked_at = now() WHERE id = $1", [dead.id]);
    expect((await t.exec(null, LOOKUP, [dead.pub, hmacOf("wrong")])).rows).toEqual([]);
    expect((await t.exec(null, LOOKUP, [dead.pub, hmacOf(dead.secret)])).rows[0]?.status).toBe("revoked");
    const old = await mint(w);
    await t.rows("UPDATE app.api_keys SET expires_at = now() - interval '1 day' WHERE id = $1", [old.id]);
    expect((await t.exec(null, LOOKUP, [old.pub, hmacOf("wrong")])).rows).toEqual([]);
    expect((await t.exec(null, LOOKUP, [old.pub, hmacOf(old.secret)])).rows[0]?.status).toBe("expired");
    const gone = await mint(w, { workspaces: [w.wsA] });
    await t.rows("DELETE FROM app.workspace_members WHERE workspace_id = $1 AND user_id = $2", [
      w.wsA,
      w.admin,
    ]);
    expect((await t.exec(null, LOOKUP, [gone.pub, hmacOf(gone.secret)])).rows[0]?.status).toBe("inactive");
    const w2 = await world();
    const held = await mint(w2, { workspaces: [w2.wsA] });
    await t.rows(
      "UPDATE app.workspace_members SET status = 'suspended' WHERE workspace_id = $1 AND user_id = $2",
      [w2.wsA, w2.admin],
    );
    expect((await t.exec(null, LOOKUP, [held.pub, hmacOf(held.secret)])).rows[0]?.status).toBe("inactive");
  });
});

describe("the reach of a key, with no revoke hook having run", () => {
  it("is the key's list intersected with the creator's live membership, in active workspaces only", async () => {
    const w = await world();
    const onlyA = await mint(w, { workspaces: [w.wsA] });
    const both = await mint(w);
    expect(await reached(onlyA.id)).toEqual([w.wsA]);
    expect(await reached(both.id)).toEqual([w.wsA, w.wsB].sort());
    await t.rows("DELETE FROM app.workspace_members WHERE workspace_id = $1 AND user_id = $2", [
      w.wsB,
      w.admin,
    ]);
    expect(await reached(both.id)).toEqual([w.wsA]);
    await t.rows(
      "UPDATE app.workspace_members SET status = 'suspended' WHERE workspace_id = $1 AND user_id = $2",
      [w.wsA, w.admin],
    );
    expect(await reached(both.id)).toEqual([]);
    await t.rows(
      "UPDATE app.workspace_members SET status = 'active' WHERE workspace_id = $1 AND user_id = $2",
      [w.wsA, w.admin],
    );
    await t.rows("UPDATE app.workspaces SET archived_at = now() WHERE id = $1", [w.wsA]);
    expect(await reached(both.id)).toEqual([]);
  });

  it("acts with the creator's new role at most after a demotion, and a re-added member restores a narrowed key", async () => {
    const w = await world();
    const { id } = await mint(w);
    await t.rows(
      `UPDATE app.workspace_members SET role_id = (SELECT id FROM app.roles WHERE workspace_id IS NULL AND key = 'viewer')
       WHERE workspace_id = $1 AND user_id = $2`,
      [w.wsA, w.admin],
    );
    const demoted = (await reach(id)).find((row) => row.workspace_id === w.wsA);
    expect(demoted?.role_key).toBe("viewer");
    expect(demoted?.permissions).not.toContain("developers.manage");
    await t.rows("DELETE FROM app.workspace_members WHERE workspace_id = $1 AND user_id = $2", [
      w.wsB,
      w.admin,
    ]);
    expect(await reached(id)).toEqual([w.wsA]);
    await t.admin((client) => plantMember(client, w.wsB, w.admin, "admin"));
    expect(await reached(id)).toEqual([w.wsA, w.wsB].sort());
    expect((await keyRow(id)).revoked_at).toBeNull();
  });
});

describe("what a key id and a user context resolve", () => {
  it("refuses a key id that is revoked, and a user context is unchanged", async () => {
    const w = await world();
    const { id } = await mint(w);
    await t.rows("UPDATE app.api_keys SET revoked_at = now() WHERE id = $1", [id]);
    expect(await reach(id)).toEqual([]);
    expect((await t.exec(asUser(w.admin), REACH)).rows.length).toBe(2);
  });

  it("never lets a key's write definers run: a service principal is refused by a user definer", async () => {
    const w = await world();
    const { id } = await mint(w);
    const answer = await t.exec(asKey(id), LEAVE, [w.wsA, w.admin, requestId(), IP]);
    expect(answer.error?.code).toBe("42501");
  });
});

describe("removing the creator", () => {
  it("narrows a key when the creator leaves one workspace and revokes it when the reach empties", async () => {
    const w = await world();
    const { id } = await mint(w);
    expect((await t.exec(asUser(w.admin), LEAVE, [w.wsB, w.admin, requestId(), IP])).error).toBeUndefined();
    expect((await keyRow(id)).revoked_at).toBeNull();
    expect(await reached(id)).toEqual([w.wsA]);
    expect((await t.exec(asUser(w.admin), LEAVE, [w.wsA, w.admin, requestId(), IP])).error).toBeUndefined();
    expect((await keyRow(id)).revoked_at).not.toBeNull();
  });

  it("revokes every key of a member removed from the organization, and none of another member's", async () => {
    const w = await world();
    const mine = [await mint(w), await mint(w, { workspaces: [w.wsA] })];
    const other = await t.admin(async (client) => {
      const user = await plantUser(client, "key-admin-2");
      for (const ws of [w.wsA, w.wsB]) await plantMember(client, ws, user, "admin");
      await plantOrgMember(client, w.org, user, "member");
      await plantOrgMember(client, w.org, w.admin, "member");
      return user;
    });
    const theirs = await mint(w, { by: other });
    const answer = await t.exec(asUser(w.orgOwner), ORG_REMOVE, [w.org, w.admin, requestId(), IP]);
    expect(answer.error).toBeUndefined();
    for (const key of mine) expect((await keyRow(key.id)).revoked_at).not.toBeNull();
    expect((await keyRow(theirs.id)).revoked_at).toBeNull();
  });

  it("keeps the old key of a member who is added again revoked and reaching nothing", async () => {
    const w = await world();
    const { id } = await mint(w, { workspaces: [w.wsA] });
    expect((await t.exec(asUser(w.admin), LEAVE, [w.wsA, w.admin, requestId(), IP])).error).toBeUndefined();
    await t.admin((client) => plantMember(client, w.wsA, w.admin, "admin"));
    expect((await keyRow(id)).revoked_at).not.toBeNull();
    expect(await reach(id)).toEqual([]);
  });
});

describe("erasing the creator", () => {
  it("erasing the creator changes api_keys only in revoked_at and keeps the key revoked", async () => {
    const s = await t.admin((client) => plantScene(client, "api-key-erasure"));
    const w: World = {
      org: s.org,
      wsA: s.ws,
      wsB: s.ws,
      admin: s.admin,
      editor: s.editor,
      orgOwner: s.owner,
      ownerA: s.owner,
    };
    const { id, pub, secret } = await mint(w, { workspaces: [s.ws] });
    const before = { ...(await keyRow(id)) };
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
    const after = { ...(await keyRow(id)) };
    const { revoked_at: wasRevoked, ...rest } = before;
    const { revoked_at: nowRevoked, ...restAfter } = after;
    expect(wasRevoked).toBeNull();
    expect(nowRevoked).not.toBeNull();
    expect(restAfter).toEqual(rest);
    expect((await t.exec(null, LOOKUP, [pub, hmacOf(secret)])).rows[0]?.status).toBe("revoked");
  });
});

describe("purging a workspace", () => {
  it("revokes a key that reached only that workspace, and keeps one that reaches another", async () => {
    const s = await t.admin((client) => plantScene(client, "api-key-purge"));
    const other = await t.admin(async (client) => {
      const ws = await plantClient(client, s.org, "keys-purge-other");
      await plantMember(client, ws, s.admin, "admin");
      return ws;
    });
    const w: World = {
      org: s.org,
      wsA: s.ws,
      wsB: other,
      admin: s.admin,
      editor: s.editor,
      orgOwner: s.owner,
      ownerA: s.owner,
    };
    const only = await mint(w, { workspaces: [s.ws] });
    const both = await mint(w, { workspaces: [s.ws, other] });
    const asked = await t.exec(seatIn(s, s.owner), SQL.requestDeletion, [
      s.ws,
      s.name,
      new Date(),
      requestId(),
      IP,
      subjectHmac(s.ws),
    ]);
    expect(asked.error).toBeUndefined();
    const purge = () => t.exec(jobAs("purge"), SQL.purge, [s.ws, later(GRACE_DAYS + 1)], "worker");
    let purged = await purge();
    // Each call removes one batch in a transaction of its own.
    while (purged.rows[0]?.outcome === "more") purged = await purge();
    expect(purged.rows[0]?.outcome).toBe("purged");
    expect((await keyRow(only.id)).revoked_at).not.toBeNull();
    expect((await keyRow(both.id)).revoked_at).toBeNull();
    expect(await reached(both.id)).toEqual([other]);
  });
});

describe("revoking and reassigning", () => {
  it("lets the creator, or a holder of the developers code in a reached workspace, revoke, and nobody else", async () => {
    const w = await world();
    const holder = await t.admin((client) =>
      plantHolderOf(client, w.wsB, ["posts.view", "developers.manage"]),
    );
    const stranger = await t.admin((client) => plantHolderOf(client, w.wsB, ["posts.view"]));
    const key = (await mint(w)).id;
    expect((await t.exec(asUser(stranger.id), REVOKE, [key, requestId(), IP])).error?.code).toBe("42501");
    expect((await t.exec(asUser(w.editor), REVOKE, [key, requestId(), IP])).error?.code).toBe("42501");
    expect((await keyRow(key)).revoked_at).toBeNull();
    expect((await t.exec(asUser(holder.id), REVOKE, [key, requestId(), IP])).error).toBeUndefined();
    expect((await keyRow(key)).revoked_at).not.toBeNull();
    const own = (await mint(w)).id;
    expect((await t.exec(asUser(w.admin), REVOKE, [own, requestId(), IP])).error).toBeUndefined();
    const audit = await t.rows(
      "SELECT workspace_id FROM app.audit_logs WHERE action = 'api_key.revoked' AND resource_id = $1",
      [own],
    );
    expect(audit.map((a) => a.workspace_id).sort()).toEqual([w.wsA, w.wsB].sort());
  });
});

describe("reassigning a key", () => {
  it("is Owner-only to reassign, needs an active member of every reached workspace, and audits both actors", async () => {
    const w = await world();
    const viewer = await t.admin(async (client) => {
      const user = await plantUser(client, "key-viewer");
      await plantMember(client, w.wsA, user, "viewer");
      return user;
    });
    const suspended = await t.admin(async (client) => {
      const user = await plantUser(client, "key-suspended");
      await plantMember(client, w.wsA, user, "viewer", "suspended");
      return user;
    });
    const { id } = await mint(w, { workspaces: [w.wsA] });
    expect((await t.exec(asUser(w.admin), REASSIGN, [id, viewer, requestId(), IP])).error?.code).toBe(
      "42501",
    );
    expect((await t.exec(asUser(w.ownerA), REASSIGN, [id, suspended, requestId(), IP])).error).toBeDefined();
    expect(
      (await t.exec(asUser(w.ownerA), REASSIGN, [id, randomUUID(), requestId(), IP])).error,
    ).toBeDefined();
    expect((await keyRow(id)).created_by_actor_ref).toBe(w.admin);
    const done = await t.exec(asUser(w.ownerA), REASSIGN, [id, viewer, requestId(), IP]);
    expect(done.error).toBeUndefined();
    expect((await keyRow(id)).created_by_actor_ref).toBe(viewer);
    expect((await reach(id)).map((row) => row.role_key)).toEqual(["viewer"]);
    const audit = await t.rows(
      "SELECT actor_ref, metadata::text AS metadata FROM app.audit_logs WHERE action = 'api_key.reassigned' AND resource_id = $1",
      [id],
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]?.actor_ref).toBe(w.ownerA);
    expect(`${audit[0]?.metadata}`).toContain(w.admin);
    expect(`${audit[0]?.metadata}`).toContain(viewer);
  });

  it("refuses a reassign to a member who is not in every reached workspace", async () => {
    const w = await world();
    const { id } = await mint(w, { workspaces: [w.wsA, w.wsB] });
    const half = await t.admin(async (client) => {
      const user = await plantUser(client, "key-half");
      await plantMember(client, w.wsA, user, "viewer");
      return user;
    });
    const orgOwnerReach = await t.exec(asUser(w.ownerA), REASSIGN, [id, half, requestId(), IP]);
    expect(orgOwnerReach.error).toBeDefined();
  });
});

describe("reassigning a key across workspaces", () => {
  it("is refused to an Owner of one reached workspace who is only an Admin of another", async () => {
    const w = await world();
    const full = await t.admin(async (client) => {
      await plantMember(client, w.wsB, w.ownerA, "admin");
      const user = await plantUser(client, "key-full");
      for (const ws of [w.wsA, w.wsB]) await plantMember(client, ws, user, "viewer");
      return user;
    });
    const { id } = await mint(w, { workspaces: [w.wsA, w.wsB] });
    const answer = await t.exec(asUser(w.ownerA), REASSIGN, [id, full, requestId(), IP]);
    expect(answer.error?.code).toBe("42501");
    expect((await keyRow(id)).created_by_actor_ref).toBe(w.admin);
  });
});

describe("api_log_write for a key", () => {
  const WRITE = "SELECT app.api_log_write($1, $2, $3, '/api/v1/x', 'GET', 200, 1, $4)";
  it("files a live key's request under the workspace, and keeps a call that does not reach it out of it", async () => {
    const w = await world();
    const { id } = await mint(w, { workspaces: [w.wsA] });
    const logged = requestId();
    expect((await t.exec(null, WRITE, ["service", id, w.wsA, logged])).error).toBeUndefined();
    const row = await t.rows(
      "SELECT principal_kind, principal_id FROM app.api_request_log WHERE request_id = $1",
      [logged],
    );
    expect(row).toEqual([{ principal_kind: "service", principal_id: id }]);
    const elsewhere = [requestId(), requestId(), requestId()];
    expect((await t.exec(null, WRITE, ["service", randomUUID(), w.wsA, elsewhere[0]])).error).toBeUndefined();
    expect((await t.exec(null, WRITE, ["service", id, w.wsB, elsewhere[1]])).error).toBeUndefined();
    await t.rows("UPDATE app.api_keys SET revoked_at = now() WHERE id = $1", [id]);
    expect((await t.exec(null, WRITE, ["service", id, w.wsA, elsewhere[2]])).error).toBeUndefined();
    const where = await t.rows(
      `SELECT (SELECT count(*)::int FROM app.api_request_log WHERE request_id = ANY ($1)) AS shown,
         (SELECT count(*)::int FROM app.api_request_log_instance WHERE request_id = ANY ($1)) AS kept`,
      [elsewhere],
    );
    expect(where).toEqual([{ shown: 0, kept: 3 }]);
  });
});

describe("retention", () => {
  it("purges a key revoked or expired more than 90 days ago, with its workspace rows, and keeps a recent one", async () => {
    const w = await world();
    const old = await mint(w);
    const recent = await mint(w);
    const stale = await mint(w);
    await t.rows("UPDATE app.api_keys SET revoked_at = now() - interval '91 days' WHERE id = $1", [old.id]);
    await t.rows("UPDATE app.api_keys SET revoked_at = now() - interval '89 days' WHERE id = $1", [
      recent.id,
    ]);
    await t.rows("UPDATE app.api_keys SET expires_at = now() - interval '91 days' WHERE id = $1", [stale.id]);
    const klass = (
      await t.rows("SELECT class FROM app.retention_classes WHERE table_name = 'app.api_keys'")
    )[0]?.class;
    expect(klass).toBeDefined();
    const purged = await t.pool("worker").query("SELECT * FROM app.purge_expired($1)", [klass]);
    expect(purged.rows[0]).toMatchObject({ removed: "2" });
    const left = await t.rows("SELECT id FROM app.api_keys WHERE id = ANY($1)", [
      [old.id, recent.id, stale.id],
    ]);
    expect(left.map((r) => r.id)).toEqual([recent.id]);
    expect(
      (await t.rows("SELECT 1 FROM app.api_key_workspaces WHERE api_key_id = ANY($1)", [[old.id, stale.id]]))
        .length,
    ).toBe(0);
  });
});

// A request the key's policy raised, with one decision on it, written as the superuser.
async function raised(w: World, key: string, state: string): Promise<string> {
  return t.admin(async (client) => {
    const policy = (
      await client.query("SELECT id FROM app.agent_policies WHERE api_key_id = $1 AND workspace_id = $2", [
        key,
        w.wsA,
      ])
    ).rows[0].id as string;
    const { post, version, variants } = await plantPost(client, w.wsA, { author: w.admin });
    await client.query("UPDATE app.post_variants SET sent_by_agent = $2 WHERE id = $1", [variants[0], key]);
    const request = (
      await client.query(
        `INSERT INTO app.approval_requests (workspace_id, post_id, version_id, kind, policy_id, agent_policy_id,
           policy_version, step_plan, variant_fingerprints, requested_by, state)
         VALUES ($1, $2, $3, 'budget', NULL, $4, 1, '[{"step_no":1,"kind":"owner_or_admin","min_approvals":1}]'::jsonb,
           jsonb_build_object($7::text, 'f'), $5, $6) RETURNING id`,
        [w.wsA, post, version, policy, key, state, variants[0]],
      )
    ).rows[0].id as string;
    await client.query(
      `INSERT INTO app.approval_decisions (workspace_id, request_id, step_no, decider_kind, decider_id, decision, cycle)
       VALUES ($1, $2, 1, 'member', $3, 'approve', 0)`,
      [w.wsA, request, w.admin],
    );
    return request;
  });
}

describe("what a key leaves behind in the approval history", () => {
  it("keeps a closed request and its decisions when the key is purged", async () => {
    const w = await world();
    const { id } = await mint(w);
    const request = await raised(w, id, "approved");
    await t.rows("UPDATE app.api_keys SET revoked_at = now() - interval '91 days' WHERE id = $1", [id]);
    const klass = (
      await t.rows("SELECT class FROM app.retention_classes WHERE table_name = 'app.api_keys'")
    )[0]?.class;
    await t.pool("worker").query("SELECT * FROM app.purge_expired($1)", [klass]);
    expect(await t.rows("SELECT id FROM app.api_keys WHERE id = $1", [id])).toEqual([]);
    expect(
      await t.rows("SELECT state, agent_policy_id FROM app.approval_requests WHERE id = $1", [request]),
    ).toEqual([{ state: "approved", agent_policy_id: null }]);
    expect(
      (await t.rows("SELECT 1 FROM app.approval_decisions WHERE request_id = $1", [request])).length,
    ).toBe(1);
  });
});

describe("the person behind a key that is gone", () => {
  it.each([
    ["its creator", false],
    ["the person it was reassigned to", true],
  ])("is still known once the key is purged: %s", async (_who, reassigned) => {
    const w = await world();
    const { id } = await mint(w, { workspaces: [w.wsA] });
    if (reassigned) {
      const moved = await t.exec(asUser(w.ownerA), REASSIGN, [id, w.editor, requestId(), IP]);
      expect(moved.error).toBeUndefined();
    }
    await t.rows("UPDATE app.api_keys SET revoked_at = now() - interval '91 days' WHERE id = $1", [id]);
    const [{ class: klass } = {}] = await t.rows(
      "SELECT class FROM app.retention_classes WHERE table_name = 'app.api_keys'",
    );
    await t.pool("worker").query("SELECT * FROM app.purge_expired($1)", [klass]);
    expect(await t.rows("SELECT id FROM app.api_keys WHERE id = $1", [id])).toEqual([]);
    const [behind] = await t.rows("SELECT app.acting_user($1) AS person", [id]);
    expect(behind?.person).toBe(reassigned ? w.editor : w.admin);
  });
});

describe("what a revoked key leaves open", () => {
  it("closes the open requests of a key when it is revoked", async () => {
    const w = await world();
    const { id } = await mint(w);
    const open = await raised(w, id, "open");
    expect((await t.exec(asUser(w.admin), REVOKE, [id, requestId(), IP])).error).toBeUndefined();
    expect(
      await t.rows("SELECT state, closed_reason FROM app.approval_requests WHERE id = $1", [open]),
    ).toEqual([{ state: "withdrawn", closed_reason: "agent_revoked" }]);
  });

  it("closes the over-budget request of a key when its creator, who needs no approval, is removed", async () => {
    const w = await world();
    const { id } = await mint(w, { workspaces: [w.wsA] });
    const open = await raised(w, id, "open");
    expect((await t.exec(asUser(w.admin), LEAVE, [w.wsA, w.admin, requestId(), IP])).error).toBeUndefined();
    expect(
      await t.rows("SELECT state, closed_reason FROM app.approval_requests WHERE id = $1", [open]),
    ).toEqual([{ state: "withdrawn", closed_reason: "agent_revoked" }]);
  });
});

describe("the policy a new key starts with", () => {
  const policiesOf = (key: string) =>
    t.rows(
      "SELECT workspace_id, mode, daily_post_cap, allowed_kinds FROM app.agent_policies WHERE api_key_id = $1 ORDER BY workspace_id",
      [key],
    );

  it("writes one bounded policy per reached workspace, with the low cap and publish-now off", async () => {
    const w = await world();
    const { id } = await mint(w);
    const rows = await policiesOf(id);
    expect(rows.map((row) => row.workspace_id)).toEqual([w.wsA, w.wsB].sort());
    for (const row of rows) {
      expect(row).toMatchObject({ mode: "bounded", daily_post_cap: 3 });
      expect([...(row.allowed_kinds as string[])].sort()).toEqual(["create_draft", "schedule"]);
    }
  });

  it("writes none for a key the definer refuses", async () => {
    const w = await world();
    const count = async () =>
      (await t.rows("SELECT count(*)::int AS n FROM app.agent_policies"))[0]?.n as number;
    const before = await count();
    const refused = await create(
      w,
      minted(w, { by: w.editor, scopes: ["channels:manage"], permissions: ["channels.manage"] }),
    );
    expect(refused.error).toBeDefined();
    expect(await count()).toBe(before);
  });
});

describe("the approvals:decide scope on a key", () => {
  const withScope = (w: World, by: string) =>
    create(
      w,
      minted(w, { by, scopes: ["approvals:decide"], permissions: ["approval.decide"], workspaces: [w.wsA] }),
    );

  it("is refused to a creator who does not hold approval.decide and given to one who does", async () => {
    const w = await world();
    const low = await withScope(w, w.editor);
    expect(low.error?.code).toBe("42501");
    const high = await withScope(w, w.admin);
    expect(high.error).toBeUndefined();
  });

  it("is refused when the permission list does not match what the scope asks for", async () => {
    const w = await world();
    const answer = await create(
      w,
      minted(w, { scopes: ["approvals:decide"], permissions: ["posts.view"], workspaces: [w.wsA] }),
    );
    expect(answer.error?.code).toBeDefined();
  });
});
