import { createAppPool } from "@shoutory/db/pool";
import { cloneTemplate, readTestEnv, type TestDatabase, withAdminClient } from "@shoutory/db/testing";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { plantCallScene } from "../../../../packages/db/test/support/ai-call-seed.js";
import { sweepAiCalls } from "../../src/jobs/ai-call-sweep.js";
import { createLogger } from "../../src/logging/logger.js";

const env = readTestEnv();
let db: TestDatabase;
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
});
afterAll(async () => {
  await db?.drop();
});

const PLANT = `INSERT INTO app.ai_calls (id, organization_id, workspace_id, key_source, purpose, provider_kind, model,
    day, reserved_credits, lease_until)
  VALUES (gen_random_uuid(), $1, $2, 'workspace', 'rewrite', 'openai', 'model-a', current_date, $3,
    clock_timestamp() + $4::interval) RETURNING id`;

describe("the sweeper of AI calls", () => {
  it("books each call past its lease at its reserve, alerts once for each and leaves a live call open", async () => {
    const { s, overdue } = await withAdminClient(env, db.name, async (admin) => {
      const scene = await plantCallScene(admin);
      const plant = async (reserve: number, lease: string) =>
        (await admin.query(PLANT, [scene.org, scene.ws, reserve, lease])).rows[0].id as string;
      const past = [await plant(700, "-1 minute"), await plant(900, "-2 minutes")];
      await plant(500, "10 minutes");
      return { s: scene, overdue: past };
    });
    const lines: string[] = [];
    const logger = createLogger({ secrets: [], stream: { write: (line) => void lines.push(line) } });
    const pool = createAppPool(db.url("worker"), () => undefined);
    try {
      expect(await sweepAiCalls({ pool, logger, now: Date.now })).toBe(2);
      expect(await sweepAiCalls({ pool, logger, now: Date.now })).toBe(0);
    } finally {
      await pool.end();
    }
    const states = await withAdminClient(env, db.name, async (admin) => {
      const sql = `SELECT state, booked_credits::int AS booked FROM app.ai_calls WHERE workspace_id = $1
        ORDER BY reserved_credits`;
      return (await admin.query(sql, [s.ws])).rows;
    });
    expect(states).toEqual([
      { state: "open", booked: null },
      { state: "expired_booked", booked: 700 },
      { state: "expired_booked", booked: 900 },
    ]);
    const alerts = lines.map((line) => JSON.parse(line)).filter((line) => line.cause === "ai_call_unsettled");
    expect(alerts.map((line) => line.callId).sort()).toEqual([...overdue].sort());
    expect(alerts[0]).toMatchObject({ workspaceId: s.ws, change: "raised", msg: "operator_alert" });
  });
});
