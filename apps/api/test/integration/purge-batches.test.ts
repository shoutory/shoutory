import { randomUUID } from "node:crypto";
import { withTenant } from "@shoutory/db/context";
import { withSystem } from "@shoutory/db/context/system";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type PurgeDeps, runPurges } from "../../src/jobs/purge.js";
import { runOver } from "../../src/jobs/run-over.js";
import { type HeadStore, headStore } from "../support/audit-seed.js";
import { addWorkspaceMember, seedOrganization, seedWorkspace, signedUser } from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

let fx: Fixture;
let store: HeadStore;
let org: string;
let owner: { id: string; cookie: string };

beforeAll(async () => {
  store = await headStore();
  fx = await startFixture({ storage: store.storage });
  owner = await signedUser(fx, "batches-owner");
  org = await seedOrganization(fx, owner.id);
}, 60_000);
afterAll(async () => {
  await fx.close();
  await store.drop();
});

const worker = () => fx.db.pool("worker");
const rows = <R = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
  fx.admin(async (a) => (await a.query(sql, params)).rows as R[]);
const run = (extra: Partial<PurgeDeps> = {}) =>
  runPurges({ pool: worker(), storage: store.storage, ledger: store.storage, now: new Date(), ...extra });

const ASKED = "deletion_requested_at = now() - interval '31 days', archived_at = now() - interval '31 days'";

// A workspace whose deletion was asked longer ago than the grace.
async function deleted(organization = org): Promise<string> {
  const ws = await seedWorkspace(fx, organization);
  await addWorkspaceMember(fx, ws, owner.id, "owner");
  await rows("INSERT INTO app.workspace_key_salts (workspace_id, salt) VALUES ($1, $2)", [
    ws,
    Buffer.alloc(32, 3),
  ]);
  await rows(`UPDATE app.workspaces SET ${ASKED} WHERE id = $1`, [ws]);
  return ws;
}
const release = (ws: string) =>
  rows("UPDATE app.workspaces SET deletion_requested_at = NULL, archived_at = NULL WHERE id = $1", [ws]);

// Posts with a version and a variant each on one channel and, where a state is given, an operation with one attempt:
// all of them in one statement.
const SEED = `WITH c AS (
    INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name, connection_state)
    VALUES ($1, 'batch-floor', 'profile', gen_random_uuid()::text, 'batch channel', 'connected') RETURNING id),
  p AS (INSERT INTO app.posts (workspace_id, author_kind, author_id)
    SELECT $1, 'user', $3 FROM generate_series(1, $2::int) RETURNING id),
  v AS (INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
    SELECT $1, p.id, 1, 'save', '{}'::jsonb, sha256(convert_to(p.id::text, 'UTF8')), $3 FROM p RETURNING post_id),
  pv AS (INSERT INTO app.post_variants (workspace_id, post_id, channel_id)
    SELECT $1, v.post_id, c.id FROM v, c RETURNING id, channel_id),
  o AS (INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
      fencing_token, last_actor, due_at, lateness_deadline, idempotency_marker, requested_by)
    SELECT $1, pv.id, pv.channel_id, 'batch-floor', 'publish.batch-floor', 'publish', $4, $5, 1, 'S', now(),
      now() + interval '2 hours', 'batch-' || pv.id, $3 FROM pv WHERE $4::text IS NOT NULL RETURNING id)
  INSERT INTO app.operation_attempts (workspace_id, operation_id, attempt_no, step, fencing_token, effect)
    SELECT $1, o.id, 1, 'commit', 1, 'none' FROM o`;

// Written past the triggers and foreign keys, which are not what is under test.
async function seed(ws: string, posts: number, state: string | null = null, effect = "confirmed") {
  await fx.admin(async (a) => {
    await a.query("SET session_replication_role = replica");
    await a.query(SEED, [ws, posts, owner.id, state, effect]);
  });
}

// What the workspace or organization still holds: every purged table of the catalog with a row of it.
async function held(scope: "workspace" | "organization", id: string): Promise<Record<string, number>> {
  const tables = await rows<{ table_name: string }>(
    "SELECT table_name FROM app.tenant_data_catalog WHERE purged AND scope = $1 AND table_name <> 'workspaces'",
    [scope],
  );
  const parent = scope === "workspace" ? "workspaces" : "organizations";
  const found: Record<string, number> = {};
  for (const [table, column] of [...tables.map((row) => [row.table_name, `${scope}_id`]), [parent, "id"]]) {
    const [row] = await rows<{ n: number }>(
      `SELECT count(*)::int AS n FROM app.${table} WHERE ${column} = $1`,
      [id],
    );
    if (row !== undefined && row.n > 0) found[table as string] = row.n;
  }
  return found;
}

const call = (ws: string, limit: number) =>
  withSystem(worker(), "purge", async (tx) => {
    const answer = await tx.query<{ outcome: string }>("SELECT app.purge_workspace($1, $2, $3) AS outcome", [
      ws,
      new Date(),
      limit,
    ]);
    return answer.rows[0]?.outcome;
  });
async function inBatches(ws: string, limit: number) {
  const outcomes = [await call(ws, limit)];
  while (outcomes.at(-1) === "more" && outcomes.length < 500) outcomes.push(await call(ws, limit));
  return outcomes;
}

// The request a post was approved by, the grant it ended in and the operation that went out on that grant.
const APPROVED = `WITH v AS (SELECT id, post_id FROM app.post_variants WHERE workspace_id = $1),
  r AS (INSERT INTO app.approval_requests (workspace_id, post_id, version_id, kind, policy_version, step_plan, state,
      variant_fingerprints, requested_by)
    SELECT $1, v.post_id, gen_random_uuid(), 'publish', 1, '[]'::jsonb, 'approved', '{}'::jsonb, $2 FROM v RETURNING id),
  g AS (INSERT INTO app.approval_grants (workspace_id, variant_id, request_id, kind, fingerprint, manifest_digest)
    SELECT $1, v.id, r.id, 'publish', 'seen', 'seen' FROM v, r RETURNING id)
  UPDATE app.operations AS o SET approval_grant_id = g.id FROM g WHERE o.workspace_id = $1`;

async function sentOnApproval(ws: string) {
  await seed(ws, 1, "published");
  await fx.admin(async (a) => {
    await a.query("SET session_replication_role = replica");
    await a.query(APPROVED, [ws, owner.id]);
  });
}

describe("a purge of work that was approved", () => {
  it("purges a workspace that sent an approved post to the end", async () => {
    const ws = await deleted();
    await sentOnApproval(ws);
    expect(await run()).toMatchObject({ purged: 1, failed: 0 });
    expect(await held("workspace", ws)).toEqual({});
  });
});

const anOrganization = async (label: string) => seedOrganization(fx, (await signedUser(fx, label)).id);
const askedDaysAgo = (organization: string, days: number) =>
  rows(
    "UPDATE app.organizations SET deletion_requested_at = now() - $2::int * interval '1 day' WHERE id = $1",
    [organization, days],
  );
const organizationStep = (organization: string) =>
  withSystem(worker(), "purge", (tx) =>
    tx.query("SELECT app.purge_organization($1, $2)", [organization, new Date()]),
  );
const workspacesOf = async (organization: string) =>
  (await rows("SELECT id FROM app.workspaces WHERE organization_id = $1", [organization])).length;

describe("an organization with no workspace left", () => {
  it("is ended by the next run after a stop between its last workspace and the final call", async () => {
    const organization = await anOrganization("batches-between");
    await seed(await deleted(organization), 1, "published");
    await askedDaysAgo(organization, 31);
    for (let calls = 0; (await workspacesOf(organization)) > 0 && calls < 100; calls++) {
      await organizationStep(organization);
    }
    expect(await held("organization", organization)).toMatchObject({ organizations: 1 });
    expect(await run()).toMatchObject({ purged: 1, failed: 0 });
    expect(await held("organization", organization)).toEqual({});
  });

  it("is ended in one run where it never had one, and where they were purged before it", async () => {
    const never = await anOrganization("batches-never");
    const before = await anOrganization("batches-before");
    await deleted(before);
    await run();
    expect(await workspacesOf(before)).toBe(0);
    for (const organization of [never, before]) await askedDaysAgo(organization, 31);
    expect(await run()).toMatchObject({ purged: 2, failed: 0 });
    for (const organization of [never, before]) {
      expect(await held("organization", organization)).toEqual({});
    }
  });

  it.each([
    ["inside its grace", 29],
    ["whose deletion was taken back", null],
  ])("is not removed by the call that removes it while %s", async (_what, days) => {
    const organization = await anOrganization(`batches-early-${days}`);
    if (days !== null) await askedDaysAgo(organization, days);
    const before = await held("organization", organization);
    expect((await organizationStep(organization)).rows).toEqual([{ purge_organization: "not_due" }]);
    expect(await held("organization", organization)).toEqual(before);
  });
});

describe("a purge waits only for work that may still be with a provider", () => {
  it.each([
    ["needs_human", "possible"],
    ["unverified", "confirmed"],
  ])("purges a workspace with an operation in %s to the end", async (state, effect) => {
    const ws = await deleted();
    await seed(ws, 1, state, effect);
    await run();
    expect(await held("workspace", ws)).toEqual({});
  });

  it.each(["dispatching", "provider_accepted", "unknown_external_state", "reconciling"])(
    "waits for an operation in %s",
    async (state) => {
      const ws = await deleted();
      await seed(ws, 1, state, "possible");
      expect((await run()).waiting).toBe(1);
      expect(await held("workspace", ws)).toMatchObject({ workspaces: 1, operations: 1 });
      await release(ws);
    },
  );
});

// The first purge stops after one batch, as a stopping process does; the next run finishes it.
async function stoppedThenFinished() {
  const stop = new AbortController();
  const stopped = await run({
    closing: stop.signal,
    revoke: async () => {
      stop.abort();
      return true;
    },
  });
  return { stopped, finished: run };
}

describe("a purge is done in batches, each in a transaction of its own", () => {
  it("resumes after a stop, leaves no row of the organization, and leaves another workspace as it was", async () => {
    const bystander = await seedWorkspace(fx, org);
    await seed(bystander, 3, "published");
    const before = await held("workspace", bystander);
    const gone = await seedOrganization(fx, (await signedUser(fx, "batches-gone")).id);
    const spaces = [await deleted(gone), await deleted(gone)];
    for (const ws of spaces) await seed(ws, 30, "published");
    await rows(
      "UPDATE app.organizations SET deletion_requested_at = now() - interval '31 days' WHERE id = $1",
      [gone],
    );

    const { stopped, finished } = await stoppedThenFinished();
    expect(stopped).toMatchObject({ waiting: 1, purged: 0, failed: 0 });
    expect(await held("organization", gone)).toMatchObject({ organizations: 1 });
    expect(await finished()).toMatchObject({ purged: 1, failed: 0 });

    for (const ws of spaces) expect(await held("workspace", ws)).toEqual({});
    expect(await held("organization", gone)).toEqual({});
    expect(await held("workspace", bystander)).toEqual(before);
  }, 60_000);

  // A superseded operation and its successor name each other; a later part of a thread names the part before it.
  it("purges a superseded pair and a thread with a dependent part in batches of two", async () => {
    const ws = await deleted();
    await seed(ws, 3);
    await fx.admin(async (a) => {
      await a.query("SET session_replication_role = replica");
      const [old, next, head, part] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
      await a.query(
        `WITH v AS (SELECT id, channel_id, row_number() OVER (ORDER BY id) AS n FROM app.post_variants
           WHERE workspace_id = $1)
         INSERT INTO app.operations (id, workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
           fencing_token, last_actor, due_at, lateness_deadline, idempotency_marker, requested_by,
           supersedes_operation_id, superseded_by_operation_id, depends_on_operation_id, part_index)
         SELECT x.id, $1, v.id, v.channel_id, 'batch-floor', 'publish.batch-floor', 'publish', x.state, 'confirmed', 1,
           'S', now(), now(), 'batch-' || x.id, $1, x.supersedes, x.superseded_by, x.depends_on, x.part
         FROM (VALUES
           ($2::uuid, 1, 'superseded_after_unknown_outcome', NULL::uuid, $3::uuid, NULL::uuid, 0),
           ($3::uuid, 1, 'published', $2::uuid, NULL, NULL, 0),
           ($4::uuid, 2, 'published', NULL, NULL, NULL, 0),
           ($5::uuid, 2, 'published', NULL, NULL, $4::uuid, 1))
           AS x (id, n, state, supersedes, superseded_by, depends_on, part)
         JOIN v ON v.n = x.n`,
        [ws, old, next, head, part],
      );
    });
    const outcomes = await inBatches(ws, 2);
    expect(outcomes.at(-1)).toBe("purged");
    expect(outcomes.length).toBeGreaterThan(3);
    expect(await held("workspace", ws)).toEqual({});
  });
});

const thirteenMinutesEachRead = () => {
  let at = 0;
  return () => {
    at += 13 * 60_000;
    return at;
  };
};

describe("a purge whose run is over", () => {
  it.each<[string, () => () => boolean]>([
    ["its twelve minutes have passed", () => runOver(thirteenMinutesEachRead())],
    ["its job was aborted", () => runOver(Date.now, AbortSignal.abort())],
  ])("takes nothing and leaves the subject due when %s", async (_when, over) => {
    const ws = await deleted();
    const counts = await run({ over: over() });
    expect(counts.purged).toBe(0);
    expect(await rows("SELECT 1 FROM app.workspaces WHERE id = $1", [ws])).toHaveLength(1);
    await run();
    expect(await rows("SELECT 1 FROM app.workspaces WHERE id = $1", [ws])).toHaveLength(0);
  });
});

describe("a purge that has begun", () => {
  it("refuses to take a deletion back after the first batch", async () => {
    const ws = await deleted();
    await seed(ws, 5);
    expect(await call(ws, 2)).toBe("more");
    const seat = {
      principalKind: "user" as const,
      principalId: owner.id,
      organizationId: org,
      workspaceIds: [ws],
      writeWorkspaceId: ws,
    };
    const restore = withTenant(fx.db.pool("app"), seat, (tx) =>
      tx.query("SELECT app.restore_workspace($1, $2, $3, $4)", [
        ws,
        new Date(),
        "req-back",
        Buffer.alloc(32),
      ]),
    );
    await expect(restore).rejects.toThrow("not_in_grace");
    expect((await inBatches(ws, 2)).at(-1)).toBe("purged");
  });
});
