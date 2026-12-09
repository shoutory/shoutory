import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSocialAccounts } from "../../../src/auth/social-accounts.js";
import { userIdOf } from "../../support/tenancy.js";
import { type Fixture, startFixture } from "./harness.js";

let fx: Fixture;
beforeAll(async () => {
  fx = await startFixture();
});
afterAll(() => fx.close());

describe("unlinking a sign-in account on a connection the server ends", () => {
  it("rejects when the server ends the held connection, and leaves nothing uncaught", async () => {
    const email = "unlink-connection@example.test";
    await fx.signedIn(email);
    const userId = await userIdOf(fx, email);
    const target = await fx.admin(async (client) => {
      await client.query(
        "INSERT INTO auth.account (account_id, provider_id, user_id) VALUES ('unlink-sub-1', 'google', $1)",
        [userId],
      );
      return (
        await client.query("SELECT id FROM auth.account WHERE provider_id = 'google' AND user_id = $1", [
          userId,
        ])
      ).rows[0].id as string;
    });
    const uncaught: Error[] = [];
    const note = (error: Error): void => void uncaught.push(error);
    process.on("uncaughtException", note);
    const lock = await fx.db.pool("owner").connect();
    try {
      await lock.query("BEGIN");
      await lock.query('SELECT 1 FROM auth."user" WHERE id = $1 FOR UPDATE', [userId]);
      const unlinking = createSocialAccounts(fx.db.pool("auth")).unlink({
        userId,
        accountId: target,
        requestId: "unlink-request-1",
        ipHmac: Buffer.alloc(32, 1),
      });
      const settled = unlinking.then(
        () => "resolved",
        (error: Error) => error.message,
      );
      const waiting = () =>
        fx.admin(
          async (client) =>
            (
              await client.query(
                "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
              )
            ).rows[0]?.pid as number | undefined,
        );
      let pid: number | undefined;
      await expect.poll(async () => (pid = await waiting()), { timeout: 10_000 }).toBeDefined();
      await fx.admin((client) => client.query("SELECT pg_terminate_backend($1)", [pid]));
      expect(await settled).toMatch(/terminat|connection error/);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(uncaught).toEqual([]);
    } finally {
      process.off("uncaughtException", note);
      await lock.query("ROLLBACK");
      lock.release();
    }
  });
});
