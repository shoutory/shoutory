import type { StorageDriver } from "@shoutory/core/storage";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runAuditExport, sweepAuditExports } from "../../src/jobs/audit-export.js";
import { type Admin, type HeadStore, headStore, isoDay, seedChainDay } from "../support/audit-seed.js";
import { addWorkspaceMember, seedOrganization, seedWorkspace, signedUser } from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

type User = { id: string; cookie: string };
let fx: Fixture;
let store: HeadStore;
let org: string;
let owner: User;
const NOW = () => new Date();

const request = (ws: string, who: User, day: string) =>
  fx.request(`/api/v1/workspaces/${ws}/audit-exports`, {
    method: "POST",
    headers: { cookie: who.cookie },
    body: { from: day, to: day },
  });
const statusOf = async (ws: string, id: string) =>
  (
    (await (
      await fx.request(`/api/v1/workspaces/${ws}/audit-exports/${id}`, { headers: { cookie: owner.cookie } })
    ).json()) as {
      data: { state: string; reason: string | null; row_count: number | null };
    }
  ).data;
const space = async (): Promise<string> => {
  const id = await seedWorkspace(fx, org);
  await addWorkspaceMember(fx, id, owner.id, "owner");
  return id;
};
const requestedId = async (ws: string, day: string, who = owner): Promise<string> => {
  const answer = await request(ws, who, day);
  expect(answer.status).toBe(201);
  return ((await answer.json()) as { data: { id: string } }).data.id;
};
const run = (ws: string, exportId: string, storage: StorageDriver = store.storage) =>
  runAuditExport({ pool: fx.db.pool("worker"), storage, now: NOW() }, { exportId, workspaceId: ws });
const rowOf = (id: string) =>
  fx.admin(
    async (a) =>
      (await a.query("SELECT state, reason, object_key FROM app.audit_exports WHERE id = $1", [id])).rows[0],
  );

beforeAll(async () => {
  store = await headStore();
  fx = await startFixture({ storage: store.storage });
  owner = await signedUser(fx, "export-run-owner");
  org = await seedOrganization(fx, owner.id);
}, 60_000);
afterAll(async () => {
  await fx.close();
  await store.drop();
});

describe("an export run that outlives its lease", () => {
  it("names its file in the row from the claim, and deletes the file it wrote when the lease was lost", async () => {
    const ws = await space();
    await fx.admin((a) => seedChainDay(a, { workspace: ws, organization: org, day: isoDay(1), rows: 2 }));
    const id = await requestedId(ws, isoDay(1));
    const key = `audit-exports/${ws}/${id}-1.csv`;
    const seen: unknown[] = [];
    const losing: StorageDriver = {
      ...store.storage,
      put: async (...args) => {
        seen.push((await rowOf(id))?.object_key);
        await store.storage.put(...args);
        await fx.admin((a) =>
          a.query("UPDATE app.audit_exports SET state = 'failed', reason = 'lease_expired' WHERE id = $1", [
            id,
          ]),
        );
      },
    };
    await run(ws, id, losing);
    expect(seen).toEqual([key]);
    expect(await store.read(key)).toBe("");
    expect(await rowOf(id)).toMatchObject({ state: "failed", reason: "lease_expired" });
  });
});

describe("an export claimed again after its lease ended", () => {
  it("keeps the file the row names when a first run that lost its claim finishes before the second", async () => {
    const ws = await space();
    await fx.admin((a) => seedChainDay(a, { workspace: ws, organization: org, day: isoDay(1), rows: 2 }));
    const id = await requestedId(ws, isoDay(1));
    const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const reached = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const putKeys: string[] = [];
    const held = (n: 0 | 1): StorageDriver => ({
      ...store.storage,
      put: async (key, ...rest) => {
        putKeys.push(key);
        reached[n]?.resolve();
        await gates[n]?.promise;
        await store.storage.put(key, ...rest);
      },
    });
    const first = run(ws, id, held(0));
    await reached[0]?.promise;
    await fx.admin((a) =>
      a.query("UPDATE app.audit_exports SET lease_expires_at = now() - interval '1 minute' WHERE id = $1", [
        id,
      ]),
    );
    const second = run(ws, id, held(1));
    await reached[1]?.promise;
    gates[0]?.resolve();
    await first;
    gates[1]?.resolve();
    await second;
    const row = await rowOf(id);
    expect(putKeys[0]).not.toBe(putKeys[1]);
    expect(row).toMatchObject({ state: "ready", object_key: putKeys[1] });
    expect(await store.read(putKeys[1] as string)).toContain("action");
    expect(await store.read(putKeys[0] as string)).toBe("");
  });
});

describe("the sweep of export files", () => {
  it("is swept: a file under audit-exports with no row goes, and one with a live row stays", async () => {
    const ws = await space();
    await fx.admin((a) => seedChainDay(a, { workspace: ws, organization: org, day: isoDay(1), rows: 1 }));
    const live = await requestedId(ws, isoDay(1));
    await run(ws, live);
    const liveKey = `audit-exports/${ws}/${live}-1.csv`;
    const orphans = [
      `audit-exports/${ws}/01a24868-b879-7dcf-9002-993c3cf6b5b7-1.csv`,
      `audit-exports/${ws}/${live}-2.csv`,
    ];
    for (const orphan of orphans) {
      await store.storage.put(orphan, new Response("left over").body as ReadableStream<Uint8Array>, 1_000);
    }
    await sweepAuditExports({ pool: fx.db.pool("worker"), storage: store.storage, now: NOW() });
    for (const orphan of orphans) expect(await store.read(orphan)).toBe("");
    expect(await store.read(liveKey)).not.toBe("");
  });
});

describe("two export requests at once", () => {
  it("answers 409 conflict to a request whose slot another request took while it was being made", async () => {
    const ws = await space();
    const pending = (a: Admin) =>
      a.query(
        `INSERT INTO app.audit_exports (workspace_id, requested_by, from_day, to_day, state, lease_expires_at, created_at)
         VALUES ($1, $2, $3::date, $3::date, 'queued', now() + interval '10 minutes', now())`,
        [ws, owner.id, isoDay(1)],
      );
    const answer = await fx.admin(async (first) => {
      await first.query("BEGIN");
      await pending(first);
      const asked = request(ws, owner, isoDay(1));
      // The request has passed its check for a running export and waits on the unique index for the other to end.
      await vi.waitFor(async () => {
        const waiting = await fx.admin((a) =>
          a.query("SELECT 1 FROM pg_locks WHERE NOT granted AND locktype = 'transactionid'"),
        );
        expect(waiting.rowCount).toBeGreaterThan(0);
      });
      await first.query("COMMIT");
      return asked;
    });
    expect(answer.status).toBe(409);
  });
});

describe("what the job re-checks when it runs", () => {
  it("lets a requester whose role holds audit.read through, whatever its rank", async () => {
    const ws = await space();
    await fx.admin((a) => seedChainDay(a, { workspace: ws, organization: org, day: isoDay(1), rows: 1 }));
    const reader = await signedUser(fx, "export-run-reader");
    const id = await fx.admin(async (a) => {
      const role = await a.query(
        "INSERT INTO app.roles (workspace_id, key, name, permissions) VALUES ($1, 'audit-reader', 'Audit reader', ARRAY['posts.view', 'audit.read']) RETURNING id",
        [ws],
      );
      await a.query(
        "INSERT INTO app.workspace_members (workspace_id, user_id, role_id, status) VALUES ($1, $2, $3, 'active')",
        [ws, reader.id, role.rows[0].id],
      );
      const made = await a.query(
        `INSERT INTO app.audit_exports (workspace_id, requested_by, from_day, to_day, state, lease_expires_at, created_at)
         VALUES ($1, $2, $3::date, $3::date, 'queued', now() + interval '10 minutes', now()) RETURNING id`,
        [ws, reader.id, isoDay(1)],
      );
      return made.rows[0].id as string;
    });
    await run(ws, id);
    expect(await statusOf(ws, id)).toMatchObject({ state: "ready" });
  });

  it("leaves out the days the retention in force has hidden since the request", async () => {
    const ws = await space();
    const old = isoDay(400);
    await fx.admin((a) => seedChainDay(a, { workspace: ws, organization: org, day: old, rows: 2 }));
    const id = await requestedId(ws, old);
    await fx.admin((a) =>
      a.query("UPDATE app.workspaces SET audit_retention_months = 12 WHERE id = $1", [ws]),
    );
    await run(ws, id);
    expect(await statusOf(ws, id)).toMatchObject({ state: "ready", row_count: 0 });
  });
});
