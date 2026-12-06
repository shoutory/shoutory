import type { AppPool } from "@shoutory/db/pool";
import { z } from "zod";
import type { OutboxHandlers } from "./outbox-relay.js";

// The removal of a member from an organization queues this after its own transaction commits; the route ends the
// sessions at once, and this handler ends them again if the process died in between. The sessions live in the schema
// of the auth role, so the handler runs with that role's pool.
const payload = z.strictObject({ user_id: z.uuid() });

export function sessionsRevokeHandler(authPool: AppPool): OutboxHandlers {
  return {
    "auth.sessions_revoke": async (event) => {
      const { user_id } = payload.parse(event.payload);
      await authPool.query("DELETE FROM auth.session WHERE user_id = $1", [user_id]);
    },
  };
}
