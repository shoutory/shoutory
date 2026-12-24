import { withHeldClient } from "@shoutory/db/locks";
import type { Ctx } from "./forward.js";
import { rolledBack } from "./social-accounts.js";

export type AuthClient = Parameters<Parameters<typeof withHeldClient>[1]>[0];

/** One transaction on the sign-in pool, for statements that must stand or fall together. */
export async function inTransaction<T>(ctx: Ctx, work: (client: AuthClient) => Promise<T>): Promise<T> {
  return withHeldClient(ctx.auth.sso.pool, async (client, doom) => {
    try {
      await client.query("BEGIN");
      const answer = await work(client);
      await client.query("COMMIT");
      return answer;
    } catch (error) {
      if (!(await rolledBack(client))) doom();
      throw error;
    }
  });
}

const deadlockLost = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === "40P01";

/** A write that shares rows with writers which lock them in another order: the loser of a deadlock runs once more. */
export async function onceMore<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!deadlockLost(error)) throw error;
    return work();
  }
}
