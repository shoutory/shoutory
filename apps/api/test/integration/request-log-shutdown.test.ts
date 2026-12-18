import { createAppPool } from "@shoutory/db/pool";
import { cloneTemplate, readTestEnv, type TestDatabase, withAdminClient } from "@shoutory/db/testing";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createLogger } from "../../src/logging/logger.js";
import { createRequestLog } from "../../src/public/v1/request-log.js";
import { settleThenEnd } from "../../src/shutdown.js";

const env = readTestEnv();
let db: TestDatabase;
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
});
afterAll(() => db.drop());

const logger = createLogger({ secrets: [], stream: { write: () => undefined } });

describe("the request log at shutdown", () => {
  it("keeps a write still queued for a connection when the pools end", async () => {
    const pool = createAppPool(db.url("app"), () => undefined, 1);
    const log = createRequestLog(pool, logger);
    const busy = await pool.connect();
    log.record({
      requestId: "req-shutdown-kept",
      workspaceId: undefined,
      userId: undefined,
      route: "/api/v1/things/{thing_id}",
      method: "GET",
      status: 200,
      durationMs: 3,
    });
    const stopping = settleThenEnd(() => log.settled(), [pool]);
    busy.release();
    await stopping;
    const rows = await withAdminClient(env, db.name, async (client) => {
      const found = await client.query(
        "SELECT 1 FROM app.api_request_log_instance WHERE request_id = 'req-shutdown-kept'",
      );
      return found.rowCount;
    });
    expect(rows).toBe(1);
  });
});
