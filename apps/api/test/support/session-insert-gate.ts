import { expect } from "vitest";
import type { Fixture } from "../integration/auth/harness.js";

// The session's insert is held, so what happens to the account falls between the checks of a sign-in and its session.
const HOLD = `CREATE TABLE public.session_gate ();
  GRANT SELECT ON public.session_gate TO PUBLIC;
  CREATE FUNCTION public.hold_session() RETURNS trigger LANGUAGE plpgsql AS
  $$ BEGIN LOCK TABLE public.session_gate IN ACCESS SHARE MODE; RETURN NEW; END $$;
  CREATE TRIGGER hold_session BEFORE INSERT ON auth.session FOR EACH ROW EXECUTE FUNCTION public.hold_session();`;
const WAITING = "SELECT 1 FROM pg_locks WHERE relation = 'public.session_gate'::regclass AND NOT granted";
const OPEN = `DROP TRIGGER hold_session ON auth.session; DROP FUNCTION public.hold_session();
  DROP TABLE public.session_gate`;

type Admin = Parameters<Parameters<Fixture["admin"]>[0]>[0];

/** Sends a sign-in, and commits `change` after the request has reached its session insert and before the insert. */
export async function sendBeforeSessionInsert(
  fx: Pick<Fixture, "admin">,
  change: (client: Admin) => Promise<unknown>,
  send: () => Promise<Response>,
): Promise<Response> {
  return fx.admin(async (client) => {
    await client.query(HOLD);
    await client.query("BEGIN; LOCK TABLE public.session_gate IN ACCESS EXCLUSIVE MODE");
    const sent = send();
    try {
      await expect.poll(async () => (await client.query(WAITING)).rowCount, { timeout: 10_000 }).toBe(1);
      await change(client);
      await client.query("COMMIT");
      return await sent;
    } finally {
      await client.query("ROLLBACK");
      await client.query(OPEN);
    }
  });
}

/** The take-over of an account, as whoever proves its mailbox makes it. */
export async function takeOver(client: Admin, userId: string): Promise<void> {
  await client.query('UPDATE auth."user" SET email_verified = false WHERE id = $1', [userId]);
  await client.query("SELECT app.account_handover($1, NULL, 'mail', 'req-take-over', NULL)", [userId]);
}
