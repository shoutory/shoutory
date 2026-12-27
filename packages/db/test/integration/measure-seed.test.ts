import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
// @ts-expect-error the seed is plain JavaScript with no declaration file
import { seedOne } from "../../../../perf/all-clients-seed.mjs";
// @ts-expect-error the measurement modules are plain JavaScript with no declaration file
import { replicate, replicationPlan, seedMedia } from "../../../../perf/measure/seed.mjs";
import { approvalDb } from "../support/approval-db.js";
import { freshWorkspace } from "../support/approval-seed.js";
import { U } from "../support/members-seed.js";

const t = approvalDb();

interface Plan {
  replicated: string[];
  skipped: { table: string; reason: string }[];
}
const plan = (): Promise<Plan> => t.admin((client) => replicationPlan(client));
const covered = (one: Plan) => [...one.replicated, ...one.skipped.map((skip) => skip.table)];

describe("the replication of the 500 real workspaces", () => {
  it("covers every table with a workspace_id column found from the catalog, or names a reason to skip it", async () => {
    const found = await t.rows(
      `SELECT format('%I.%I', n.nspname, c.relname) AS name
         FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE a.attname = 'workspace_id' AND NOT a.attisdropped AND n.nspname = 'app'
          AND c.relkind IN ('r', 'p') AND NOT c.relispartition`,
    );
    const answer = await plan();
    expect(found.length).toBeGreaterThan(20);
    expect(found.filter((one) => !covered(answer).includes(one.name))).toEqual([]);
    for (const one of answer.skipped) expect(one.reason, one.table).not.toBe("");
  });

  it("copies a seeded workspace three times with every row of every covered table", async () => {
    const copies = 3;
    const source = await t.admin(async (client) => {
      const id = await freshWorkspace(client);
      await client.query(seedOne(id, 20));
      await client.query(seedMedia(id, 5, U.owner));
      return id;
    });
    const written: Record<string, number> = await t.admin((client) =>
      replicate(client, { sources: [source], copies }),
    );
    expect(written["app.posts"]).toBe(copies * 20);
    expect(written["app.media_assets"]).toBe(copies * 5);
    for (const table of (await plan()).replicated) {
      const [row] = await t.rows(`SELECT count(*)::int AS n FROM ${table} WHERE workspace_id = $1`, [source]);
      expect(written[table], table).toBe(copies * row?.n);
    }
    // No copied row points at a row that was not copied.
    const orphans = await t.rows(
      `SELECT 'variants' AS kind, count(*)::int AS n FROM app.post_variants v
         WHERE NOT EXISTS (SELECT 1 FROM app.posts p WHERE p.workspace_id = v.workspace_id AND p.id = v.post_id)
       UNION ALL
       SELECT 'requests', count(*)::int FROM app.approval_requests r
         WHERE NOT EXISTS (SELECT 1 FROM app.posts p WHERE p.workspace_id = r.workspace_id AND p.id = r.post_id)
       UNION ALL
       SELECT 'members', count(*)::int FROM app.workspace_members m
         WHERE NOT EXISTS (SELECT 1 FROM app.roles r WHERE r.id = m.role_id)`,
    );
    expect(orphans.filter((row) => row.n > 0)).toEqual([]);
  });

  it("finds a tenant table added after the plan was written, from the catalog and not from a list", async () => {
    const table = `app.measure_tenant_${randomUUID().slice(0, 8)}`;
    await t.admin((client) => client.query(`CREATE TABLE ${table} (workspace_id uuid NOT NULL, note text)`));
    expect(covered(await plan())).toContain(table);
  });
});

// A running installation has told its authors of what it published, so a look for notices finds none of them new.
describe("the published posts of a seeded workspace", () => {
  it("are all marked as told, at the level the look asks for", async () => {
    const id = await t.admin(async (client) => {
      const made = await freshWorkspace(client);
      await client.query(seedOne(made, 40));
      return made;
    });
    const [found] = await t.rows(
      `SELECT count(*)::int AS published,
           count(*) FILTER (WHERE v.notice_next_at IS DISTINCT FROM 'infinity')::int AS waiting,
           count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM app.notifications n
           WHERE n.workspace_id = v.workspace_id AND n.kind = 'post_published' AND n.subject_id = v.post_id
             AND n.level = 'd' || extract(epoch FROM v.due_at)::bigint))::int AS untold
         FROM app.post_variants v WHERE v.workspace_id = $1 AND v.published_at IS NOT NULL`,
      [id],
    );
    expect([found?.published, found?.untold, found?.waiting]).toEqual([5, 0, 0]);
  });
});
