import type { Fixture } from "../integration/auth/harness.js";

/**
 * Sends a request whose session is ended under it, the way a take-over of the account does: the person's row is held
 * and the sessions deleted, and that commits only once the request waits for the row or has been answered.
 */
export async function sendAsSessionsEnd(
  fx: Pick<Fixture, "admin">,
  userId: string,
  send: () => Promise<Response>,
): Promise<Response> {
  return fx.admin(async (client) => {
    await client.query("BEGIN");
    await client.query('SELECT 1 FROM auth."user" WHERE id = $1 FOR NO KEY UPDATE', [userId]);
    await client.query("DELETE FROM auth.session WHERE user_id = $1", [userId]);
    let answered = false;
    const sent = send().finally(() => {
      answered = true;
    });
    const blocked = "SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid() = ANY (pg_blocking_pids(pid))";
    for (let at = 0; at < 400 && !answered && (await client.query(blocked)).rowCount === 0; at++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await client.query("COMMIT");
    return sent;
  });
}
