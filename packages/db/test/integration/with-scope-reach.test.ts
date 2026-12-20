import { Pool, type PoolClient } from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { type ScopeRequest, withScope } from "../../src/context/with-scope.js";
import type { TenantTx } from "../../src/context/with-tenant.js";
import { approvalDb } from "../support/approval-db.js";
import { freshWorkspace, plantChannel } from "../support/approval-seed.js";
import { plantHolderOf, plantUser } from "../support/custom-roles-seed.js";
import { OA, U } from "../support/members-seed.js";

const t = approvalDb();

const REACH = `SELECT coalesce(current_setting('app.workspace_ids', true), '') AS workspace_ids,
  coalesce(current_setting('app.organization_id', true), '') AS organization_id,
  coalesce(current_setting('app.write_workspace_id', true), '') AS write_workspace_id,
  pg_backend_pid() AS pid`;
const EMPTY = { workspace_ids: "", organization_id: "", write_workspace_id: "" };

// A pool of one client, so the next query after a scope returns is on the very connection the scope used, and a
// recorder of every statement that client is sent.
const pools: Pool[] = [];
function onePool() {
  const texts: string[] = [];
  const pool = new Pool({ ...t.pool("app").options, max: 1 });
  pool.on("connect", (client: PoolClient) => {
    const inner = client.query.bind(client) as (...args: unknown[]) => unknown;
    (client as unknown as { query: unknown }).query = (...args: unknown[]) => {
      const first = args[0];
      texts.push(typeof first === "string" ? first : String((first as { text?: unknown }).text));
      return inner(...args);
    };
  });
  pools.push(pool);
  return { pool, texts };
}
afterAll(async () => {
  await Promise.all(pools.map((pool) => pool.end()));
});

const reachOf = async (pool: Pool) => (await pool.query(REACH)).rows[0] as Record<string, unknown>;

async function scene() {
  return t.admin(async (admin) => {
    const ws = await freshWorkspace(admin);
    const sibling = await freshWorkspace(admin);
    const archived = await freshWorkspace(admin);
    const deleting = await freshWorkspace(admin);
    await admin.query("UPDATE app.workspaces SET archived_at = now() WHERE id = $1", [archived]);
    await admin.query(
      "UPDATE app.workspaces SET archived_at = now(), deletion_requested_at = now() WHERE id = $1",
      [deleting],
    );
    const viewerOnly = await plantHolderOf(admin, archived, ["posts.view", "library.view"], "view-only");
    return {
      ws,
      sibling,
      archived,
      deleting,
      viewerOnly: viewerOnly.id,
      channels: [await plantChannel(admin, ws), await plantChannel(admin, sibling)] as const,
    };
  });
}

const request = (target: string, write: boolean, permission?: ScopeRequest["permission"]): ScopeRequest => ({
  target,
  write,
  ...(permission ? { permission } : {}),
});

describe("the reach dies with the transaction", () => {
  it("is empty on the same connection after a granted write scope and after a denial", async () => {
    const found = await scene();
    const { pool } = onePool();
    const granted = await withScope(pool, U.owner, request(found.ws, true, "posts.edit"), async (tx) => {
      const [row] = (await tx.query(REACH)).rows;
      return row as Record<string, unknown>;
    });
    if (!granted.ok) throw new Error("the owner was refused");
    expect(granted.value).toMatchObject({ workspace_ids: `{${found.ws}}`, organization_id: OA });
    const { pid } = granted.value;
    expect(await reachOf(pool)).toEqual({ ...EMPTY, pid });

    const denied = await withScope(pool, U.viewer, request(found.ws, true, "settings.manage"), async () => 1);
    expect(denied).toEqual({ ok: false, denial: "forbidden" });
    expect(await reachOf(pool)).toEqual({ ...EMPTY, pid });
  });

  it("is empty on the same connection after the handler throws", async () => {
    const found = await scene();
    const { pool } = onePool();
    let pid: unknown;
    await expect(
      withScope(pool, U.owner, request(found.ws, true, "posts.edit"), async (tx) => {
        pid = (await tx.query(REACH)).rows[0]?.pid;
        throw new Error("the handler failed");
      }),
    ).rejects.toThrow("the handler failed");
    expect(pid).toEqual(expect.any(Number));
    expect(await reachOf(pool)).toEqual({ ...EMPTY, pid });
  });
});

describe("the statements of a scoped request", () => {
  it.each([
    ["read", false],
    ["write", true],
  ])("a scoped %s runs BEGIN, the context, one access statement and COMMIT", async (_title, write) => {
    const found = await scene();
    const { pool, texts } = onePool();
    await pool.query("SELECT 1");
    texts.length = 0;
    const answer = await withScope(pool, U.owner, request(found.ws, write, "posts.view"), async () => 1);
    expect(answer.ok).toBe(true);
    expect(texts).toHaveLength(4);
  });
});

describe("the reach the handler sees", () => {
  it("is the one named workspace, writable only in a write scope", async () => {
    const found = await scene();
    const both = await t.admin(async (admin) => {
      const person = await plantUser(admin, "two-workspaces");
      for (const ws of [found.ws, found.sibling]) {
        await admin.query(
          `INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
           VALUES ($1, $2, (SELECT r.id FROM app.roles r WHERE r.workspace_id IS NULL AND r.key = 'admin'))`,
          [ws, person.id],
        );
      }
      return person.id;
    });
    const { pool } = onePool();
    // Sequential: the transaction has one connection.
    const rename = async (tx: TenantTx) => {
      const counts: (number | null)[] = [];
      for (const id of [found.ws, found.sibling]) {
        const done = await tx.query("UPDATE app.workspaces SET colour = colour WHERE id = $1", [id]);
        counts.push(done.rowCount);
      }
      return counts;
    };

    const write = await withScope(pool, both, request(found.ws, true), async (tx) => ({
      reach: (await tx.query(REACH)).rows[0],
      visible: (await tx.query("SELECT id FROM app.channels ORDER BY id")).rows,
      renamed: await rename(tx),
    }));
    expect(write).toMatchObject({
      ok: true,
      value: {
        reach: { workspace_ids: `{${found.ws}}`, organization_id: OA, write_workspace_id: found.ws },
        visible: [{ id: found.channels[0] }],
        renamed: [1, 0],
      },
    });
    const read = await withScope(pool, both, request(found.ws, false), async (tx) => ({
      reach: (await tx.query(REACH)).rows[0],
      renamed: await rename(tx),
    }));
    expect(read).toMatchObject({
      ok: true,
      value: { reach: { workspace_ids: `{${found.ws}}`, write_workspace_id: "" }, renamed: [0, 0] },
    });
  });
});

describe("the order of the answers", () => {
  it("gives forbidden before archived, deletion_pending before a write, and not_found to an outsider", async () => {
    const found = await scene();
    const ran: string[] = [];
    const run = async () => {
      ran.push("ran");
      return 1;
    };
    const { pool } = onePool();
    const answers = {
      withoutCode: await withScope(pool, found.viewerOnly, request(found.archived, true, "posts.edit"), run),
      archivedWrite: await withScope(pool, U.orgAdmin, request(found.archived, true, "posts.edit"), run),
      deletingWrite: await withScope(pool, U.orgAdmin, request(found.deleting, true, "posts.edit"), run),
      outsider: await withScope(pool, U.outsider, request(found.archived, false), run),
    };
    expect(ran).toEqual([]);
    expect(answers).toEqual({
      withoutCode: { ok: false, denial: "forbidden" },
      archivedWrite: { ok: false, denial: "archived" },
      deletingWrite: { ok: false, denial: "deletion_pending" },
      outsider: { ok: false, denial: "not_found" },
    });
  });

  it("still opens an archived workspace for a read", async () => {
    const found = await scene();
    const { pool } = onePool();
    const answer = await withScope(
      pool,
      U.orgAdmin,
      request(found.archived, false, "posts.view"),
      async () => 7,
    );
    expect(answer).toEqual({ ok: true, value: 7 });
  });
});
