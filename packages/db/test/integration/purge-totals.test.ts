import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import { plantChannel, plantSpace, plantTarget, type Space, type Target } from "../support/outcome-seed.js";
import { EVERY_OUTCOME, type PlatformDb, plantDue, platformDb } from "../support/platform-seed.js";
import { openTx } from "../support/race.js";

const sent = () => new Date(Date.now() - 3_600_000);

// More targets than one batch of the calls below takes: every outcome, a thread of two parts, one partly published by
// its second part, one of another origin and one that a restore holds, which counts nowhere.
const MIXED: readonly Target[] = [
  ...EVERY_OUTCOME,
  { operations: [{ attempts: [{ at: sent(), effectAt: sent() }] }, { part: 1 }] },
  { operations: [{}, { part: 1, state: "missed", settled: sent() }] },
  { origin: "api" },
  { more: { restore_held_at: sent() } },
];

// Evidence that the word of the person leans on, which the database removes with neither of them left behind.
const EVIDENCE = `WITH found AS (
    INSERT INTO app.operation_evidence (workspace_id, operation_id, kind, level, outcome_kind, source, observed_at)
    SELECT s.workspace_id, s.operation_id, 'verified', 'read_back', 'post', 'adapter', now()
      FROM app.operation_resolutions AS s WHERE s.workspace_id = $1 RETURNING id, operation_id)
  UPDATE app.operation_resolutions AS s SET absence_evidence_id = found.id FROM found
    WHERE s.operation_id = found.operation_id`;

/** A workspace with the mixed targets on two networks, its purge due. */
async function mixedDue(db: PlatformDb, name: string): Promise<Space> {
  const space = await plantDue(db, name, MIXED);
  await db.plant(async (client: Client) => {
    const channel = await plantChannel(client, space.workspace, `${name}-second`, { provider: "second" });
    for (const target of EVERY_OUTCOME) await plantTarget(client, space, { ...target, channel });
    await client.query(EVIDENCE, [space.workspace]);
  });
  return space;
}

// What the rows that are left say, added to what purges have kept.
const LIVE_AND_KEPT = `SELECT provider_id, origin, outcome, sum(total)::int AS total FROM (
    SELECT provider_id, origin, outcome, count(*) AS total
      FROM app.target_outcomes('-infinity', 'infinity') GROUP BY 1, 2, 3
    UNION ALL SELECT provider_id, origin, outcome, total FROM app.removed_totals) AS x
  GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`;

async function totals(db: PlatformDb) {
  const figures = await db.figures(null);
  return {
    rows: await db.rows(LIVE_AND_KEPT),
    platform: { posts: figures.posts, by_network: figures.by_network, by_origin: figures.by_origin },
  };
}

// One batch of two variants a call.
const LIMIT = 20;

async function toTheEnd(db: PlatformDb, workspace: string, after?: (call: number) => Promise<void>) {
  const outcomes: (string | undefined)[] = [];
  do {
    outcomes.push(await db.purge("workspace", workspace, LIMIT));
    await after?.(outcomes.length);
  } while (outcomes.at(-1) === "more" && outcomes.length < 200);
  return outcomes;
}

// Each row here makes dozens of calls, one batch at a time.
describe("the totals between the batches of a purge", { timeout: 30_000 }, () => {
  const db = platformDb();

  it("are those of before the first call after every one, by network, origin and outcome", async () => {
    const gone = await mixedDue(db, "between");
    const before = await totals(db);
    expect(new Set(before.rows.map((row) => row.outcome))).toEqual(
      new Set(["published", "partly_published", "failed", "missed", "recorded"]),
    );
    const outcomes = await toTheEnd(db, gone.workspace, async (call) => {
      expect(await totals(db), `after call ${call}`).toEqual(before);
    });
    expect(outcomes.length).toBeGreaterThan(5);
    expect(outcomes.at(-1)).toBe("purged");
  });

  it("are the same where a batch is cancelled in the middle and the run is begun again", async () => {
    const gone = await mixedDue(db, "cut");
    const before = await totals(db);
    for (let call = 1; call <= 3; call += 1) {
      expect(await db.purge("workspace", gone.workspace, LIMIT)).toBe("more");
      expect(await totals(db), `after call ${call}`).toEqual(before);
    }
    // A statement that the timeout cancels undoes its batch, as this rollback does.
    const cut = await openTx(db.pool("worker"), { principalKind: "job", jobPurpose: "purge" });
    await cut.query("SELECT app.purge_workspace($1, now(), $2)", [gone.workspace, LIMIT]);
    await cut.query("ROLLBACK");
    cut.release();
    expect(await totals(db), "after the cancelled call").toEqual(before);
    const outcomes = await toTheEnd(db, gone.workspace, async (call) => {
      expect(await totals(db), `after call ${call} of the next run`).toEqual(before);
    });
    expect(outcomes.at(-1)).toBe("purged");
  });
});

describe("two workspaces purged at once", { timeout: 30_000 }, () => {
  const db = platformDb();

  // They share every row of the totals, which each batch takes in one order.
  it("end without waiting on each other in a circle, and lose and double nothing", async () => {
    const one = await mixedDue(db, "beside-one");
    const two = await mixedDue(db, "beside-two");
    const before = await totals(db);
    const ran = await Promise.all([toTheEnd(db, one.workspace), toTheEnd(db, two.workspace)]);
    expect(ran.map((outcomes) => outcomes.at(-1))).toEqual(["purged", "purged"]);
    expect(await totals(db)).toEqual(before);
  });
});

const POSTS = 3000;
const PUBLISHED = `WITH p AS (INSERT INTO app.posts (workspace_id, author_kind, author_id, status)
      SELECT $1, 'user', $3, 'published' FROM generate_series(1, $2::int) RETURNING id),
  v AS (INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, text, due_at)
      SELECT $1, p.id, $4, 'settled', '', now() FROM p RETURNING id)
  INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
      fencing_token, last_actor, due_at, lateness_deadline, idempotency_marker, requested_by, settled_at)
  SELECT $1, v.id, $4, 'fixture', 'publish.fixture', 'publish', 'published', 'confirmed', 1, 'S', now(),
      now() + interval '2 hours', 'bound-' || v.id, $3, now() FROM v`;

const READ = `SELECT sum(seq_tup_read + coalesce(idx_tup_fetch, 0))::int AS n FROM pg_stat_xact_all_tables
  WHERE schemaname = 'app' AND relname = 'operations'`;

// One batch in a transaction of its own, and how many operation rows it read. The view also holds what earlier
// transactions of this connection read and have not handed over yet, so that is the difference of two looks.
async function rowsReadByOneCall(db: PlatformDb, workspace: string) {
  const tx = await openTx(db.pool("worker"), { principalKind: "job", jobPurpose: "purge" });
  try {
    const before = await tx.query(READ);
    const done = await tx.query("SELECT app.purge_workspace($1, now(), 100) AS outcome", [workspace]);
    const after = await tx.query(READ);
    await tx.query("COMMIT");
    const read = (after.rows[0]?.n as number) - (before.rows[0]?.n as number);
    return { outcome: done.rows[0]?.outcome as string, read };
  } finally {
    await tx.query("ROLLBACK");
    tx.release();
  }
}

describe("a batch of a purge of a large workspace", { timeout: 30_000 }, () => {
  const db = platformDb();

  it("reads a few of its operations, never all of them", async () => {
    const gone = await plantDue(db, "large", []);
    await db.plant(async (client) => {
      // Another workspace's rows, so that reading the table from end to end is never the cheaper plan.
      for (const space of [gone, await plantSpace(client, "bystander")]) {
        await client.query(PUBLISHED, [space.workspace, POSTS, space.author, space.channel]);
      }
    });
    await db.rows("ANALYZE app.operations, app.post_variants, app.posts");
    for (let call = 1; call <= 3; call += 1) {
      const batch = await rowsReadByOneCall(db, gone.workspace);
      expect(batch.outcome).toBe("more");
      // A batch removes ten variants; reading each of them a few times over stays far below this.
      expect(batch.read, `call ${call}`).toBeLessThan(500);
    }
  });
});
