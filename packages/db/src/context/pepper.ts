import type { SealedSecret } from "@shoutory/core/crypto";
import { pepperVersion } from "@shoutory/core/crypto/digest";
import type { AppConnection } from "../pool.js";

// A row that keeps a keyed digest takes the pepper's name from the context as its default, so it can be told later
// which pepper made it.

/** Names the pepper in use on a new connection. */
export const labelPepper =
  (pepper: SealedSecret) =>
  async (client: AppConnection): Promise<void> => {
    await client.query("SELECT set_config('app.pepper_version', $1, false)", [pepperVersion(pepper)]);
  };

/**
 * A FROM item for one statement whose rows were keyed under another pepper, named by the statement's first parameter:
 * null keeps the connection's own, and "" says none is known.
 */
export const LABELLED_BY_FIRST = `FROM (SELECT set_config('app.pepper_version',
  coalesce($1, current_setting('app.pepper_version', true), ''), true)) AS label`;
