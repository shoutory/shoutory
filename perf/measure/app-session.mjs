// The options the app's own connections are opened with: a plan taken without them is not the plan the app gets.
import { SESSION_OPTIONS } from "../../packages/db/src/pool.ts";

const SETTINGS = [...SESSION_OPTIONS.matchAll(/-c (\w+)=(\S+)/g)].map(([, name, value]) => [name, value]);

/** Sets them for the rest of the open transaction. */
export async function asAppSession(client) {
  for (const setting of SETTINGS) await client.query("SELECT set_config($1, $2, true)", setting);
}
