import { randomUUID } from "node:crypto";
import { createAppPool } from "@shoutory/db/pool";
import { cloneTemplate, readTestEnv, type TestDatabase, withAdminClient } from "@shoutory/db/testing";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { recomputeZones } from "../../src/jobs/zone-recompute.js";
import { createLogger } from "../../src/logging/logger.js";
import { seedWorkspace } from "../support/ledger-seed.js";

// What the job adds to the definers: it reads the stored string, resolves each target's time, applies it and stores the
// new string last. The guards of the apply itself are asserted where the definer is.
const env = readTestEnv();
let db: TestDatabase;
let ws: string;
let channel: string;
let lines: string[] = [];
const logger = createLogger({ secrets: [], stream: { write: (line) => void lines.push(line) } });
const admin = <T>(run: Parameters<typeof withAdminClient<T>>[2]) => withAdminClient(env, db.name, run);
const rows = (sql: string, params: unknown[] = []) =>
  admin(async (client) => (await client.query(sql, params)).rows);

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  ws = await admin((client) => seedWorkspace(client));
  channel = (
    await rows(
      `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name, connection_state)
       VALUES ($1, 'zone-job', 'profile', $2, $2, 'connected') RETURNING id`,
      [ws, randomUUID()],
    )
  )[0]?.id as string;
});
afterAll(() => db.drop());

// The database refuses to move a target whose due time has passed, by its own clock, which a test cannot set. So the
// fold and the gap are the New York changes of next calendar year (first Sunday of November, second Sunday of March),
// which are always ahead whatever day the suite runs.
function sundayOfNextYear(month: number, nth: number): string {
  const year = new Date().getUTCFullYear() + 1;
  const firstDay = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const day = 1 + ((7 - firstDay) % 7) + 7 * (nth - 1);
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}
const FOLD_DAY = sundayOfNextYear(11, 1);
const GAP_DAY = sundayOfNextYear(3, 2);

interface Planted {
  local?: string;
  zone?: string;
  /** The due time the row holds now, which the zone data may disagree with. */
  dueAt?: string;
  choice?: string;
  operation?: "pending";
  state?: string;
}
async function plant(o: Planted = {}): Promise<string> {
  const [post] = await rows(
    "INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, 'user', $2, 'scheduled') RETURNING id",
    [ws, randomUUID()],
  );
  const [variant] = await rows(
    `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, local_due, due_tz, due_at,
       due_disambiguation)
     VALUES ($1, $2, $3, $8, $4, $5, $6, $7) RETURNING id`,
    [
      ws,
      post?.id,
      channel,
      o.local ?? "2099-06-01T09:00",
      o.zone ?? "Europe/Berlin",
      o.dueAt ?? "2099-06-01T08:00:00Z",
      o.choice ?? null,
      o.state ?? "scheduled",
    ],
  );
  if (o.operation !== undefined) await plantOperation(variant?.id as string);
  return variant?.id as string;
}
async function plantOperation(variant: string): Promise<void> {
  await admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
         fencing_token, last_actor, idempotency_marker, requested_by, lease_seconds, due_at, next_attempt_at,
         lateness_deadline)
       VALUES ($1, $2, $3, 'zone-job', 'publish.zone-job', 'publish', 'pending', 'none', 1, 'S', $4, $5, 60, now(),
         now(), now() + interval '2 hours')`,
      [ws, variant, channel, randomUUID(), randomUUID()],
    );
    await client.query("COMMIT");
  });
}
const dueOf = async (id: string) =>
  new Date(
    String((await rows("SELECT due_at FROM app.post_variants WHERE id = $1", [id]))[0]?.due_at),
  ).toISOString();
const intentOf = async (id: string) =>
  (
    await rows(
      `SELECT to_char(local_due, 'YYYY-MM-DD"T"HH24:MI') AS local_due, due_tz, due_disambiguation
       FROM app.post_variants WHERE id = $1`,
      [id],
    )
  )[0];
const stored = async () => (await rows("SELECT rule FROM app.zone_rule_state"))[0]?.rule ?? null;
async function setStored(rule: string | null): Promise<void> {
  await rows("DELETE FROM app.zone_rule_state");
  if (rule !== null) await rows("INSERT INTO app.zone_rule_state (rule) VALUES ($1)", [rule]);
}
const run = async (rule = "tz=new") => {
  lines = [];
  const workers = createAppPool(db.url("worker"), () => undefined);
  try {
    return await recomputeZones({ pool: workers, logger, rule: () => rule });
  } finally {
    await workers.end();
  }
};
const logged = (word: string) => lines.filter((line) => line.includes(word));

describe("the nightly zone recompute", () => {
  it("moves due_at to what the zone data says now and keeps local_due, due_tz and the stored choice", async () => {
    await setStored("tz=old");
    const fold = await plant({
      local: `${FOLD_DAY}T01:30`,
      zone: "America/New_York",
      choice: "later",
      dueAt: `${FOLD_DAY}T05:30:00Z`,
    });
    await run();
    expect(await dueOf(fold)).toBe(`${FOLD_DAY}T06:30:00.000Z`);
    expect(await intentOf(fold)).toEqual({
      local_due: `${FOLD_DAY}T01:30`,
      due_tz: "America/New_York",
      due_disambiguation: "later",
    });
    expect(await stored()).toBe("tz=new");
  });

  it("an unchanged rule string touches nothing", async () => {
    await setStored("tz=new");
    const target = await plant();
    expect((await run()).ran).toBe(false);
    expect(await dueOf(target)).toBe("2099-06-01T08:00:00.000Z");
  });

  it("runs when no state row exists", async () => {
    await setStored(null);
    const target = await plant();
    expect((await run()).ran).toBe(true);
    expect(await dueOf(target)).toBe("2099-06-01T07:00:00.000Z");
    expect(await stored()).toBe("tz=new");
  });

  it("a fold that appears with no stored choice takes the earlier instant", async () => {
    await setStored("tz=old");
    const fold = await plant({
      local: `${FOLD_DAY}T01:30`,
      zone: "America/New_York",
      dueAt: `${FOLD_DAY}T06:30:00Z`,
    });
    await run();
    expect(await dueOf(fold)).toBe(`${FOLD_DAY}T05:30:00.000Z`);
    expect((await intentOf(fold))?.due_disambiguation).toBeNull();
  });

  it("a gap that appears under a stored later shifts forward and keeps later", async () => {
    await setStored("tz=old");
    const gap = await plant({
      local: `${GAP_DAY}T02:30`,
      zone: "America/New_York",
      choice: "later",
      dueAt: `${GAP_DAY}T12:00:00Z`,
    });
    await run();
    expect(await dueOf(gap)).toBe(`${GAP_DAY}T07:30:00.000Z`);
    expect((await intentOf(gap))?.due_disambiguation).toBe("later");
  });
});

describe("a target that waits for approval", () => {
  it.each(["needs_approval", "approved"])(
    "in %s moves, and is due at its wall time once approved",
    async (state) => {
      await setStored("tz=old");
      const waiting = await plant({ state });
      await run();
      // What an approval does to the target; it takes the instant the row holds.
      await rows("UPDATE app.post_variants SET schedule_state = 'scheduled' WHERE id = $1", [waiting]);
      expect(await dueOf(waiting)).toBe("2099-06-01T07:00:00.000Z");
    },
  );
});

describe("a target the job cannot move", () => {
  it("a zone the runtime refuses is logged, left where it is, and the run still finishes", async () => {
    await setStored("tz=old");
    const unknown = await plant({ zone: "Mars/Base" });
    const fine = await plant();
    const answer = await run();
    expect(await dueOf(unknown)).toBe("2099-06-01T08:00:00.000Z");
    expect(await dueOf(fine)).toBe("2099-06-01T07:00:00.000Z");
    expect(logged("could not resolve")).toHaveLength(1);
    expect(answer.ran).toBe(true);
    expect(await stored()).toBe("tz=new");
  });

  it("the closing log line counts the targets the database refused to move", async () => {
    await setStored("tz=old");
    const busy = await plant({ operation: "pending" });
    const answer = await run();
    expect(await dueOf(busy)).toBe("2099-06-01T08:00:00.000Z");
    expect(answer.skipped).toBeGreaterThanOrEqual(1);
    const [closing] = logged("zone recompute finished");
    expect(closing).toMatch(new RegExp(`"skipped":${answer.skipped}\\b`));
    expect(closing).toMatch(new RegExp(`"moved":${answer.moved}\\b`));
  });
});

describe("a run that stops after its targets were moved", () => {
  it("leaves the old rule string, and the next run converges", async () => {
    await setStored("tz=old");
    const target = await plant();
    await expect(run("x".repeat(201))).rejects.toMatchObject({ code: "23514" });
    expect(await dueOf(target)).toBe("2099-06-01T07:00:00.000Z");
    expect(await stored()).toBe("tz=old");

    await run();
    expect(await stored()).toBe("tz=new");
    expect(await dueOf(target)).toBe("2099-06-01T07:00:00.000Z");
  });
});
