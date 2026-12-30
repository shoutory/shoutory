import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import { plantAiKey, plantEntry, plantGrant, SEALED_COLUMNS } from "../support/ai-seed.js";
import { approvalDb, IP, requestId } from "../support/approval-db.js";
import { plantClient, plantMember, plantOrganization, plantUser } from "../support/clients-seed.js";
import { seatIn } from "../support/erasure-seed.js";
import { closeAll } from "../support/hold-seed.js";
import { openTx, waitsOn } from "../support/race.js";

// A customer's own model servers: who reads them, who adds and removes them, and what a removal ends.
const t = approvalDb();

async function staffed(admin: Client, label: string) {
  const { org, owner } = await plantOrganization(admin);
  const ws = await plantClient(admin, org, label);
  const [member, manager] = [await plantUser(admin, "ai-plain"), await plantUser(admin, "ai-manager")];
  await plantMember(admin, ws, member, "editor");
  await plantMember(admin, ws, manager, "admin");
  for (const user of [member, manager]) {
    await admin.query(
      "INSERT INTO app.organization_members (organization_id, user_id, org_role) VALUES ($1, $2, 'member')",
      [org, user],
    );
  }
  return { org, owner, ws, member, manager };
}

type Staffed = Awaited<ReturnType<typeof staffed>>;

const as = (a: Staffed, user: string) => seatIn(a, user);

const add = (a: Staffed, user: string, host: string) =>
  t.exec(as(a, user), "SELECT app.ai_host_add($1, $2, 'https', $3, 443, '/v1', $4, $5)", [
    a.org,
    randomUUID(),
    host,
    requestId(),
    IP,
  ]);

const remove = (a: Staffed, user: string, entry: string) =>
  t.exec(as(a, user), "SELECT app.ai_host_remove($1, $2, $3, $4) AS id", [a.org, entry, requestId(), IP]);

const viewOf = (a: Staffed, user: string) =>
  t.exec(as(a, user), "SELECT app.ai_workspace_view($1) AS view", [a.ws]);

describe("who reads and writes the servers", () => {
  it("a plain member reads no server row and no list; a settings manager reads the choices; the owner reads the rows", async () => {
    const a = await t.admin(async (admin) => {
      const seats = await staffed(admin, "hosts-read");
      await plantEntry(admin, seats.org, seats.owner);
      return seats;
    });
    const rows = (user: string) => t.exec(as(a, user), "SELECT host FROM app.ai_host_allowlist");
    expect((await rows(a.member)).rows).toEqual([]);
    expect((await rows(a.manager)).rows).toEqual([]);
    expect((await rows(a.owner)).rows).toEqual([{ host: "llm.example.test" }]);
    expect((await viewOf(a, a.member)).error?.code).toBe("42501");
    const view = (await viewOf(a, a.manager)).rows[0]?.view as { servers: { host: string }[] };
    expect(view.servers.map((server) => server.host)).toEqual(["llm.example.test"]);
    for (const user of [a.member, a.manager]) {
      const list = await t.exec(as(a, user), "SELECT app.ai_org_view($1)", [a.org]);
      expect(list.error?.code).toBe("SH403");
      expect((await add(a, user, "new.example.test")).error?.code).toBe("SH403");
    }
  });

  it("a personal organization's owner adds a server", async () => {
    const a = await t.admin(async (admin) => {
      const seats = await staffed(admin, "hosts-personal");
      await admin.query("UPDATE app.organizations SET type = 'personal' WHERE id = $1", [seats.org]);
      return seats;
    });
    expect((await add(a, a.owner, "own.example.test")).error).toBeUndefined();
  });
});

describe("the servers an organization holds", () => {
  it("a 21st live server is refused and the same address twice is a conflict; a removed one leaves room", async () => {
    const a = await t.admin((admin) => staffed(admin, "hosts-cap"));
    for (let at = 1; at <= 20; at += 1) {
      expect((await add(a, a.owner, `s${at}.example.test`)).error, `server ${at}`).toBeUndefined();
    }
    expect((await add(a, a.owner, "s21.example.test")).error).toMatchObject({
      code: "53400",
      message: "ai_host: limit_reached",
    });
    const [first] = await t.rows("SELECT id FROM app.ai_host_allowlist WHERE organization_id = $1 LIMIT 1", [
      a.org,
    ]);
    expect((await remove(a, a.owner, first?.id as string)).error).toBeUndefined();
    const [taken] = await t.rows(
      "SELECT host FROM app.ai_host_allowlist WHERE organization_id = $1 AND state = 'active' LIMIT 1",
      [a.org],
    );
    expect((await add(a, a.owner, taken?.host as string)).error).toMatchObject({
      code: "SH409",
      message: "ai_host: conflict",
    });
    expect((await add(a, a.owner, "s21.example.test")).error).toBeUndefined();
  });
});

describe("a removed server", () => {
  it("removing an entry revokes its keys in the same transaction and names them", async () => {
    const planted = await t.admin(async (admin) => {
      const a = await staffed(admin, "hosts-remove");
      const entry = await plantEntry(admin, a.org, a.owner);
      const on = { organization: a.org, user: a.owner, kind: "openai_compatible", entry };
      const own = await plantAiKey(admin, { ...on, scope: "workspace", workspace: a.ws });
      const shared = await plantAiKey(admin, { ...on, scope: "org" });
      await plantGrant(admin, { organization: a.org, key: shared, workspace: a.ws, user: a.owner });
      const vendor = await plantAiKey(admin, { organization: a.org, user: a.owner, scope: "org" });
      return { a, entry, own, shared, vendor };
    });
    const { a, entry, own, shared, vendor } = planted;

    // A removal that is refused changes nothing.
    expect((await remove(a, a.manager, entry)).error?.code).toBe("SH403");
    const gone = await remove(a, a.owner, entry);
    expect(gone.rows.map((row) => row.id).sort()).toEqual([own, shared].sort());

    const keys = await t.rows(
      `SELECT id, revoked_at IS NULL AS live, num_nonnulls(${SEALED_COLUMNS.join(", ")}) AS sealed
         FROM app.ai_credentials WHERE organization_id = $1`,
      [a.org],
    );
    expect(Object.fromEntries(keys.map((key) => [key.id, [key.live, key.sealed]]))).toEqual({
      [own]: [false, 0],
      [shared]: [false, 0],
      [vendor]: [true, SEALED_COLUMNS.length],
    });
    const left = await t.rows(
      `SELECT (SELECT count(*) FROM app.ai_credential_workspaces WHERE organization_id = $1)::int AS grants,
         (SELECT state FROM app.ai_host_allowlist WHERE id = $2) AS state`,
      [a.org, entry],
    );
    expect(left[0]).toEqual({ grants: 0, state: "removed" });
    const audit = await t.rows(
      "SELECT action, count(*)::int AS n FROM app.audit_logs WHERE organization_id = $1 OR workspace_id = $2 GROUP BY action ORDER BY action",
      [a.org, a.ws],
    );
    expect(audit).toEqual([
      { action: "ai_host.removed", n: 1 },
      { action: "ai_key.revoked", n: 2 },
    ]);
    expect((await remove(a, a.owner, entry)).error?.code).toBe("42501");
  });
});

/** Two workspaces on one server, the higher id's key saved first: in key order its audit row would come first. */
async function twoOnOneServer(admin: Client, label: string) {
  const a = await staffed(admin, label);
  const spaces = [a.ws, await plantClient(admin, a.org, `${label}-second`)].sort();
  const [low, high] = spaces as [string, string];
  const entry = await plantEntry(admin, a.org, a.owner);
  const on = {
    organization: a.org,
    user: a.owner,
    kind: "openai_compatible",
    entry,
    scope: "workspace",
  } as const;
  for (const workspace of [high, low]) await plantAiKey(admin, { ...on, workspace });
  return { a, entry, heads: { none: null, low, high } };
}

const APPEND =
  "SELECT app.audit_append($1, NULL, 'job', 'test', 'audit.test', 'test', 'test', 'test', NULL, '{}')";

describe("a removal takes the audit heads in the order every other writer does", () => {
  // Each row: what the other writer holds, then what it asks for, as `null` for the head of no workspace.
  it.each([
    ["the lower workspace, then the higher", "low", "high"],
    ["the head of no workspace, then a workspace", "none", "low"],
  ] as const)("a writer holding %s is not deadlocked", async (_name, first, second) => {
    const { a, entry, heads } = await t.admin((admin) => twoOnOneServer(admin, `heads-${first}`));
    const writer = await openTx(t.adminPool(), null);
    const remover = await openTx(t.pool("app"), as(a, a.owner));
    try {
      const pid = async (client: typeof writer) =>
        (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
      const [writerPid, removerPid] = [await pid(writer), await pid(remover)];
      await writer.query(APPEND, [heads[first]]);
      const removal = remover
        .query("SELECT app.ai_host_remove($1, $2, $3, $4)", [a.org, entry, requestId(), IP])
        .then(
          () => undefined,
          (error: { code?: string }) => error.code,
        );
      await waitsOn(t.rows, removerPid, writerPid);
      await writer.query(APPEND, [heads[second]]);
      await writer.query("COMMIT");
      expect(await removal).toBeUndefined();
    } finally {
      await closeAll(writer, remover);
    }
  });
});
