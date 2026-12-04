import { randomUUID } from "node:crypto";
import { createAppPool } from "@shoutory/db/pool";
import { cloneTemplate, readTestEnv, type TestDatabase, withAdminClient } from "@shoutory/db/testing";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { recheckManifests } from "../../src/jobs/manifest-fingerprint-recheck.js";
import { createLogger } from "../../src/logging/logger.js";
import { seedWorkspace } from "../support/ledger-seed.js";

// The job passes the registry's digests to the definer and reports how many grants it ended; what the definer does to a
// grant is asserted where it lives.
const env = readTestEnv();
let db: TestDatabase;
const logger = createLogger({ secrets: [], stream: { write: () => undefined } });
const admin = <T>(run: Parameters<typeof withAdminClient<T>>[2]) => withAdminClient(env, db.name, run);

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
});
afterAll(() => db.drop());

// A scheduled target of an approved request, with its live publish grant on the digest the provider had.
async function plantLiveGrant(): Promise<string> {
  return admin(async (client) => {
    const ws = await seedWorkspace(client);
    const planted = await client.query(
      `WITH ch AS (
         INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name,
           connection_state) VALUES ($1, 'recheck-job', 'profile', $2, $2, 'connected') RETURNING id),
       po AS (
         INSERT INTO app.posts (workspace_id, author_kind, author_id, status)
           VALUES ($1, 'user', $3, 'scheduled') RETURNING id),
       ve AS (
         INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
           SELECT $1, po.id, 1, 'scheduled', '{}'::jsonb, decode(repeat('ab', 32), 'hex'), $3 FROM po RETURNING id),
       va AS (
         INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, local_due, due_tz, due_at,
             frozen_version_id)
           SELECT $1, po.id, ch.id, 'scheduled', '2099-06-01 09:00', 'UTC', '2099-06-01 09:00+00', ve.id
           FROM po, ch, ve RETURNING id),
       pl AS (INSERT INTO app.approval_policies (workspace_id) VALUES ($1) RETURNING id),
       rq AS (
         INSERT INTO app.approval_requests (workspace_id, post_id, version_id, kind, policy_id, policy_version,
             step_plan, state, variant_fingerprints, requested_by)
           SELECT $1, po.id, ve.id, 'publish', pl.id, 1, '[]'::jsonb, 'approved', '{}'::jsonb, $3
           FROM po, ve, pl RETURNING id)
       INSERT INTO app.approval_grants (workspace_id, variant_id, request_id, kind, fingerprint, manifest_digest)
         SELECT $1, va.id, rq.id, 'publish', 'recheck-fingerprint', 'digest-before' FROM va, rq
         RETURNING variant_id`,
      [ws, randomUUID(), randomUUID()],
    );
    return planted.rows[0].variant_id as string;
  });
}

describe("the manifest recheck job", () => {
  it("ends a live grant whose provider digest changed and reports it once", async () => {
    const pool = createAppPool(db.url("worker"), () => undefined);
    try {
      const variant = await plantLiveGrant();
      expect(await recheckManifests({ pool, logger, digests: { "recheck-job": "digest-before" } })).toEqual({
        revoked: 0,
      });
      expect(await recheckManifests({ pool, logger, digests: { "recheck-job": "digest-after" } })).toEqual({
        revoked: 1,
      });
      const state = await admin(
        async (client) =>
          (await client.query("SELECT schedule_state FROM app.post_variants WHERE id = $1", [variant]))
            .rows[0].schedule_state as string,
      );
      expect(state).toBe("needs_approval");
    } finally {
      await pool.end();
    }
  });
});
