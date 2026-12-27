import { randomUUID } from "node:crypto";
import { SealedSecret } from "@shoutory/core/crypto";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FAKE_CLIENT } from "../support/oauth-fake.js";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { type Fixture, PEPPER, startFixture } from "./auth/harness.js";

// The detail a channel screen adds to the row: its quotas read through the definer that counts only this workspace's
// rows, even when the same provider account is connected in another workspace.
const manifest = manifestSchema.parse({
  ...fixtureOAuthManifest,
  quotas: [{ name: "posts", max: 10, windowSeconds: 3600 }],
});
let fx: Fixture;
let editor: { id: string; cookie: string };
let ws: string;
let other: string;
let channel: string;
const ACCOUNT = "detail-shared-account";

beforeAll(async () => {
  fx = await startFixture({
    channels: {
      providers: {
        fixture_oauth: {
          adapter: createFixtureAdapter({ baseUrl: "http://127.0.0.1:1", clientId: FAKE_CLIENT }),
          manifest,
        },
      },
      fetch,
      pepper: new SealedSecret(PEPPER),
    },
  });
  const founder = await signedUser(fx, "detail-org");
  const org = await seedOrganization(fx, founder.id);
  ws = await seedWorkspace(fx, org);
  other = await seedWorkspace(fx, org);
  editor = await signedUser(fx, "detail-editor");
  await addWorkspaceMember(fx, ws, editor.id, "editor");
  channel = await seedChannel(fx, ws, "connected", ACCOUNT, "fixture_oauth");
  await seedChannel(fx, other, "connected", ACCOUNT, "fixture_oauth");
  await fx.admin(async (client) => {
    await client.query("SET session_replication_role = replica");
    try {
      for (const [workspace, state] of [
        [ws, "booked"],
        [ws, "refunded"],
        [other, "booked"],
        [other, "booked"],
      ] as const) {
        await client.query(
          `INSERT INTO app.provider_quota_ledger (workspace_id, provider_id, provider_account_id, quota_key, operation_id,
             attempt_id, state, at)
           VALUES ($1, 'fixture_oauth', $2, 'posts', $3, $4, $5, now() - interval '5 minutes')`,
          [workspace, ACCOUNT, randomUUID(), randomUUID(), state],
        );
      }
    } finally {
      await client.query("SET session_replication_role = origin");
    }
  });
}, 60_000);
afterAll(() => fx.close());

const read = (id: string, workspace = ws) =>
  fx.request(`/api/v1/workspaces/${workspace}/channels/${id}/detail`, { headers: { cookie: editor.cookie } });

describe("the channel detail read", () => {
  it("counts the quota from this workspace's rows only and reports no snapshot before a check", async () => {
    const answer = await read(channel);
    expect(answer.status).toBe(200);
    const body = (await answer.json()) as {
      data: { snapshot: unknown; operations: unknown[]; quotas: Record<string, unknown>[] };
    };
    expect(body.data.snapshot).toBeNull();
    expect(body.data.operations).toEqual([]);
    expect(body.data.quotas).toEqual([{ name: "posts", capacity: 10, window_seconds: 3600, used: 1 }]);
  });

  it("answers only the fields the screen shows for the snapshot and each operation", async () => {
    const lonely = await seedChannel(fx, ws, "connected", "detail-fields-account", "fixture_oauth");
    await fx.admin(async (client) => {
      await client.query(
        `INSERT INTO app.channel_capability_snapshots (workspace_id, channel_id, epoch, manifest_digest, api_version,
           capabilities, limits)
         VALUES ($1, $2, 1, 'digest-detail-fields', 'v2', '["text"]'::jsonb, '{"text": 500}'::jsonb)`,
        [ws, lonely],
      );
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(
        `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
           reason_code, last_actor, due_at, next_attempt_at, lateness_deadline, idempotency_marker, frozen_version_id,
           frozen_snapshot_hash, requested_by, lease_seconds, fencing_token)
         VALUES ($1, $2, $3, 'fixture_oauth', 'publish.fixture_oauth', 'publish', 'paused', 'none', 'quota',
           'S', now() - interval '2 minutes', now() - interval '1 minute', now() + interval '2 hours', $4, $5,
           decode(repeat('ab', 32), 'hex'), $6, 60, 1)`,
        [ws, randomUUID(), lonely, `detail-${randomUUID()}`, randomUUID(), editor.id],
      );
      await client.query("COMMIT");
    });
    const answer = await read(lonely);
    expect(answer.status).toBe(200);
    const body = (await answer.json()) as {
      data: { snapshot: Record<string, unknown>; operations: Record<string, unknown>[] };
    };
    expect(Object.keys(body.data.snapshot).sort()).toEqual([
      "api_version",
      "capabilities",
      "observed_at",
      "sunset_at",
    ]);
    expect(body.data.operations.map((row) => Object.keys(row).sort())).toEqual([
      ["excerpt", "id", "kind", "state", "updated_at"],
    ]);
  });

  it("answers not_found for a channel of another workspace", async () => {
    const answer = await read(channel, other);
    expect(answer.status).toBe(404);
  });
});
