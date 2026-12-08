import { cloneTemplate, readTestEnv, withAdminClient } from "@shoutory/db/testing";
import { describe, expect, inject, it } from "vitest";
import { createLogger } from "../../src/logging/logger.js";
import { startListener } from "../../src/realtime/listener.js";

const testEnv = readTestEnv();

describe("the event listener", () => {
  it("leaves no connection behind when it is closed before its first connection is made", async () => {
    const db = await cloneTemplate(testEnv, inject("shoutoryTemplate"));
    try {
      const logger = createLogger({ secrets: [], stream: { write: () => undefined } });
      const listener = startListener(db.url("app"), () => undefined, logger);
      await listener.close();
      const connections = () =>
        withAdminClient(testEnv, "postgres", async (admin) =>
          Number(
            (
              await admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1", [
                db.name,
              ])
            ).rows[0].n,
          ),
        );
      await expect.poll(connections, { timeout: 3_000 }).toBe(0);
    } finally {
      await db.drop();
    }
  });
});
