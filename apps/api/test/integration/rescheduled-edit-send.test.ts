import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withSystem } from "@shoutory/db/context/system";
import { createRegistry } from "@shoutory/provider-sdk/registry";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { fixtureManifest } from "@shoutory/testkit/fixture-provider/manifest";
import { startFixtureSimulator } from "@shoutory/testkit/fixture-provider/simulator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runTurn } from "../../src/jobs/ledger/turn.js";
import { createLogger } from "../../src/logging/logger.js";
import { createFsDriver } from "../../src/storage/fs-driver.js";
import { connectChannel, ledgerCredentials } from "../support/ledger-credentials.js";
import { seedFrozenVersion } from "../support/ledger-seed.js";
import { addWorkspaceMember, seedOrganization, seedWorkspace, signedUser } from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

// A missed post that is edited and given a new time, followed to what the network receives.
type User = { id: string; cookie: string };
let fx: Fixture;
let sim: Awaited<ReturnType<typeof startFixtureSimulator>>;
let author: User;
let ws: string;

beforeAll(async () => {
  sim = await startFixtureSimulator();
  fx = await startFixture();
  author = await signedUser(fx, "resend-author");
  ws = await seedWorkspace(fx, await seedOrganization(fx, author.id));
  await addWorkspaceMember(fx, ws, author.id, "owner");
});
afterAll(async () => {
  await fx.close();
  await sim.close();
});

/** A post whose time passed without a send, then edited: its target holds no frozen version. */
async function missedThenEdited() {
  const account = `resend-${randomUUID().slice(0, 8)}`;
  const pool = fx.db.pool("worker");
  const channel = await connectChannel(pool, { workspace: ws, provider: "fixture", account });
  return fx.admin(async (client) => {
    const id = async (sql: string, params: unknown[]) =>
      (await client.query(sql, params)).rows[0].id as string;
    const post = await id(
      "INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, 'user', $2, 'scheduled') RETURNING id",
      [ws, author.id],
    );
    const frozen = await seedFrozenVersion(client, ws, post, channel);
    const variant = await client.query(
      `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, due_at, local_due, due_tz)
       VALUES ($1, $2, $3, 'settled', now() - interval '1 day', '2099-06-01 09:00', 'UTC') RETURNING id, due_at`,
      [ws, post, channel],
    );
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
         last_actor, due_at, next_attempt_at, lateness_deadline, idempotency_marker, frozen_version_id,
         frozen_snapshot_hash, requested_by, lease_seconds, fencing_token)
       VALUES ($1, $2, $3, 'fixture', 'publish.fixture', 'publish', 'missed', 'none', 'S', now(), now(), now(), $4, $5,
         decode(repeat('ab', 32), 'hex'), $6, 60, 1)`,
      [ws, variant.rows[0].id, channel, `resend-${randomUUID()}`, frozen, author.id],
    );
    await client.query("COMMIT");
    const edited = await id(
      `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
       SELECT workspace_id, post_id, 2, 'save', jsonb_set(snapshot, '{draft,variants,0,text}', '"the edited words"'),
         decode(repeat('cd', 32), 'hex'), created_by
       FROM app.post_versions WHERE id = $1 RETURNING id`,
      [frozen],
    );
    await client.query("UPDATE app.posts SET current_version_id = $2 WHERE id = $1", [post, edited]);
    return { post, variant: variant.rows[0].id as string, dueAt: variant.rows[0].due_at.toISOString() };
  });
}

/** One admission and one worker turn, as the publish queue runs them. */
async function send() {
  const pool = fx.db.pool("worker");
  const registry = createRegistry([fixtureManifest]);
  const adapters = { fixture: createFixtureAdapter({ baseUrl: sim.url }) };
  const fetchFor = () => fetch;
  await withSystem(pool, "ledger", (tx) =>
    tx.query("SELECT * FROM app.admit_due_targets(100, $1::jsonb)", [
      JSON.stringify({
        fixture: { margin_seconds: 300, lease_seconds: { publish: 60, edit: 60, delete: 60 } },
      }),
    ]),
  );
  return runTurn({
    pool,
    registry,
    adapters,
    fetchFor,
    credentials: ledgerCredentials(pool, { registry, adapters, fetchFor }),
    logger: createLogger({ secrets: [], stream: { write: () => undefined } }),
    boss: { send: async () => null },
    storage: createFsDriver(join(tmpdir(), "shoutory-resend-unused")),
    queue: "publish.fixture",
    owner: "resend-test",
    closing: new AbortController().signal,
  });
}

describe("what the worker sends for a post moved after it was missed", () => {
  it("a rescheduled edited post sends the edited text", async () => {
    const planted = await missedThenEdited();
    const moved = await fx.request(`/api/v1/workspaces/${ws}/posts/${planted.post}/reschedule`, {
      method: "POST",
      headers: { cookie: author.cookie, "idempotency-key": randomUUID() },
      body: {
        variant_id: planted.variant,
        local_due: "2099-07-01T10:00",
        due_tz: "UTC",
        expected_due_at: planted.dueAt,
      },
    });
    expect(moved.status).toBe(200);
    // The new time, brought to now.
    await fx.admin((client) =>
      client.query("UPDATE app.post_variants SET due_at = now() - interval '5 seconds' WHERE id = $1", [
        planted.variant,
      ]),
    );
    await send();
    expect(sim.stored().map((post) => post.text)).toEqual(["the edited words"]);
  });
});
