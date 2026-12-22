import { randomUUID } from "node:crypto";
import { allowedPayload } from "@shoutory/core/events/catalog";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";
import { asUser, attempt, commitAs, seedMembers, U, WA } from "../support/members-seed.js";

// One outbox row for each change of a channel, named after what the channel became.
const env = readTestEnv();
let db: TestDatabase;
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);

async function plant(state: string): Promise<string> {
  const id = randomUUID();
  await admin((client) =>
    client.query(
      `INSERT INTO app.channels (id, workspace_id, provider_id, account_kind, provider_account_id, display_name,
         connection_state, state_reason)
       VALUES ($1::uuid, $2, 'fixture-oauth', 'profile', $1::text, 'event channel', $3::text,
         CASE WHEN $3::text = 'disabled' THEN 'admin_disabled' END)`,
      [id, WA, state],
    ),
  );
  return id;
}
// Only the presence of an active credential is read, so its bytes are placeholders.
async function plantCredential(channel: string): Promise<void> {
  await admin((client) =>
    client.query(
      `INSERT INTO app.channel_credentials (workspace_id, channel_id, generation, kind, format_version, key_id, iv,
         ciphertext, auth_tag, wrap_iv, wrap_tag, wrapped_dek)
       VALUES ($1, $2, 1, 'channel_token', 1, 'k1', decode(repeat('00', 12), 'hex'), decode('00', 'hex'),
         decode(repeat('00', 16), 'hex'), decode(repeat('00', 12), 'hex'), decode(repeat('00', 16), 'hex'),
         decode(repeat('00', 32), 'hex'))`,
      [WA, channel],
    ),
  );
}
const eventsOf = (id: string) =>
  admin(
    async (client) =>
      (
        await client.query(
          `SELECT type, payload->>'state' AS state, workspace_id FROM app.outbox
             WHERE payload->>'channel_id' = $1 ORDER BY type`,
          [id],
        )
      ).rows,
  );

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await admin((client) => seedMembers(client));
});
afterAll(() => db.drop());

const CHANGES = [
  ["a disable", "connected", "channel_disable($1, $2, 'r', NULL)", "channel.updated", "disabled"],
  [
    "an enable with no usable credential",
    "disabled",
    "channel_enable($1, $2, 'r', NULL)",
    "channel.needs_reconnect",
    "needs_reconnect",
  ],
  [
    "an enable with a usable credential",
    "disabled",
    "channel_enable($1, $2, 'r', NULL)",
    "channel.updated",
    "connected",
    "credential",
  ],
  ["a rename", "connected", "channel_rename($1, $2, 'new name')", "channel.updated", "connected"],
  [
    "a disconnect",
    "connected",
    "channel_disconnect($1, $2, 'r', NULL)",
    "channel.disconnected",
    "disconnected",
  ],
  [
    "a confirmation",
    "pending_confirmation",
    "confirm_linked_channel($1, $2, 'r', decode(repeat('00', 32), 'hex'))",
    "channel.connected",
    "connected",
  ],
] as const;

describe("a change of a channel", () => {
  it.each(CHANGES)("%s writes one row", async (_name, from, sql, type, state, holds?: string) => {
    const id = await plant(from);
    if (holds === "credential") await plantCredential(id);
    await attempt(db.pool("app"), asUser(U.admin), `SELECT app.${sql}`, [WA, id]);
    expect(await eventsOf(id)).toEqual([]);
    await commitAs(db.pool("app"), U.admin, `SELECT app.${sql}`, [WA, id]);
    expect(await eventsOf(id)).toEqual([{ type, state, workspace_id: WA }]);
    const [{ payload }] = await admin(
      async (client) =>
        (await client.query("SELECT payload FROM app.outbox WHERE payload->>'channel_id' = $1", [id])).rows,
    );
    expect(allowedPayload(type, payload)).toEqual(payload);
  });

  it("a rename to the name it already has writes no row", async () => {
    const id = await plant("connected");
    await commitAs(db.pool("app"), U.admin, "SELECT app.channel_rename($1, $2, 'same name')", [WA, id]);
    await commitAs(db.pool("app"), U.admin, "SELECT app.channel_rename($1, $2, 'same name')", [WA, id]);
    expect(await eventsOf(id)).toHaveLength(1);
  });

  it("a refused change writes no row", async () => {
    const id = await plant("disabled");
    await attempt(db.pool("app"), asUser(U.viewer), "SELECT app.channel_enable($1, $2, 'r', NULL)", [WA, id]);
    expect(await eventsOf(id)).toEqual([]);
  });
});
