import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { keepLastBreakGlass } from "../../../src/auth/sso/enforcement.js";
import { userIdOf } from "../../support/tenancy.js";
import { type Fixture, startFixture } from "./harness.js";

let fx: Fixture;
beforeAll(async () => {
  fx = await startFixture();
});
afterAll(() => fx.close());

describe("keeping the last break-glass owner on a connection the server ends", () => {
  it("rejects when the server ends the held connection while the change runs, and leaves nothing uncaught", async () => {
    const email = "break-glass-connection@example.test";
    await fx.signedIn(email);
    const id = await userIdOf(fx, email);
    const uncaught: Error[] = [];
    const note = (error: Error): void => void uncaught.push(error);
    process.on("uncaughtException", note);
    try {
      const ctx = { auth: { sso: { pool: fx.db.pool("auth") } } } as unknown as Parameters<
        typeof keepLastBreakGlass
      >[0];
      const run = keepLastBreakGlass(ctx, id, async () => {
        await fx.admin((client) =>
          client.query(
            "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction' AND query LIKE '%sso_last_break_glass%'",
          ),
        );
        await new Promise((resolve) => setTimeout(resolve, 300));
      });
      await expect(run).rejects.toThrow(/terminat|connection error/);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(uncaught).toEqual([]);
    } finally {
      process.off("uncaughtException", note);
    }
  });
});
