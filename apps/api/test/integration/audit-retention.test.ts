import { headObjectKey } from "@shoutory/core/audit/signing";
import { type StorageDriver, StorageError } from "@shoutory/core/storage";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeAuditHeads } from "../../src/jobs/audit-head-close.js";
import { purgeExpired } from "../../src/jobs/maintenance.js";
import { createLogger } from "../../src/logging/logger.js";
import {
  bodyOf,
  type HeadStore,
  headStore,
  isoDay,
  seedChainDay,
  signingEnv,
} from "../support/audit-seed.js";
import {
  addOrganizationMember,
  addWorkspaceMember,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

type User = { id: string; cookie: string };
let fx: Fixture;
let org: string;
let ws: string;
let owner: User;
let orgOwner: User;

const RETENTION = (id: string) => `/api/v1/workspaces/${id}/audit-retention`;
const FLOOR = (id: string) => `/api/v1/organizations/${id}/audit-retention-floor`;
const put = (path: string, who: User, body: unknown) =>
  fx.request(path, { method: "PUT", headers: { cookie: who.cookie }, body });
const read = async (path: string, who: User) =>
  (await (await fx.request(path, { headers: { cookie: who.cookie } })).json()) as {
    data: Record<string, number>;
  };
const codeOf = async (answer: Response) => ((await answer.json()) as { error: { code: string } }).error.code;

beforeAll(async () => {
  fx = await startFixture();
  [owner, orgOwner] = await Promise.all([
    signedUser(fx, "retention-owner"),
    signedUser(fx, "retention-org-owner"),
  ]);
  org = await seedOrganization(fx, orgOwner.id);
  ws = await seedWorkspace(fx, org);
  await addWorkspaceMember(fx, ws, owner.id, "owner");
}, 60_000);
afterAll(() => fx.close());

describe("workspace retention and the organization floor", () => {
  it.each([
    [11, 400],
    [85, 400],
    [18.5, 400],
    [12, 200],
    [84, 200],
  ])(
    "a retention of %s months answers %s and an accepted value is the one read back",
    async (months, status) => {
      const current = await fx.request(RETENTION(ws), { headers: { cookie: owner.cookie } });
      expect([
        current.status,
        ((await current.clone().json()) as { data?: { months?: number } }).data?.months,
      ]).toEqual([200, expect.any(Number)]);
      const before = (await read(RETENTION(ws), owner)).data.months;
      const answer = await put(RETENTION(ws), owner, { months });
      expect(answer.status).toBe(status);
      expect((await read(RETENTION(ws), owner)).data.months).toBe(status === 200 ? months : before);
    },
  );

  it("a value below the organization floor is refused, the floor needs an organization owner, and the effective value is the greater", async () => {
    expect((await put(FLOOR(org), orgOwner, { months: 36 })).status).toBe(200);
    const refused = await put(RETENTION(ws), owner, { months: 24 });
    expect([refused.status, await codeOf(refused)]).toEqual([422, "unprocessable_content"]);
    expect((await read(RETENTION(ws), owner)).data).toMatchObject({ floor_months: 36, effective_months: 84 });
    expect((await put(RETENTION(ws), owner, { months: 36 })).status).toBe(200);
    expect((await read(RETENTION(ws), owner)).data).toMatchObject({ months: 36, effective_months: 36 });
    expect((await put(FLOOR(org), owner, { months: 12 })).status).toBeGreaterThanOrEqual(403);
  });
});

describe("changing retention: step-up and the audit row", () => {
  it.each([
    [
      "the workspace value",
      () => put(RETENTION(ws), owner, { months: 48 }),
      () => read(RETENTION(ws), owner),
    ],
    [
      "the organization floor",
      () => put(FLOOR(org), orgOwner, { months: 30 }),
      () => read(RETENTION(ws), owner),
    ],
  ])("%s needs a recent step-up and changes nothing without it", async (_label, change, current) => {
    const before = JSON.stringify(await current());
    await fx.admin((a) => a.query("UPDATE app.session_step_ups SET at = at - interval '11 minutes'"));
    const refused = await change();
    expect([refused.status, await codeOf(refused)]).toEqual([403, "step_up_required"]);
    expect(JSON.stringify(await current())).toBe(before);
  });

  it("an accepted change writes one audit row, and an Editor cannot change the value", async () => {
    const editor = await signedUser(fx, "retention-editor");
    await addWorkspaceMember(fx, ws, editor.id, "editor");
    expect((await put(RETENTION(ws), editor, { months: 60 })).status).toBe(403);
    const fresh = await signedUser(fx, "retention-fresh-owner");
    await addWorkspaceMember(fx, ws, fresh.id, "admin");
    const count = () =>
      fx.admin(
        async (a) =>
          (
            await a.query(
              "SELECT count(*)::int AS n FROM app.audit_logs WHERE action = 'audit.retention_changed'",
            )
          ).rows[0].n,
      );
    const before = await count();
    expect((await put(RETENTION(ws), fresh, { months: 60 })).status).toBe(200);
    expect(await count()).toBe(before + 1);
  });
});

describe("reading the organization floor", () => {
  it("is answered to an owner or admin of the organization and to no one else", async () => {
    const floor = await fx.admin(
      async (a) =>
        (
          await a.query("SELECT audit_retention_floor_months AS m FROM app.organizations WHERE id = $1", [
            org,
          ])
        ).rows[0].m as number,
    );
    const admin = await signedUser(fx, "retention-org-admin");
    await addOrganizationMember(fx, org, admin.id, "admin");
    const member = await signedUser(fx, "retention-org-member");
    await addOrganizationMember(fx, org, member.id, "member");
    const get = async (who: User) => {
      const answer = await fx.request(FLOOR(org), { headers: { cookie: who.cookie } });
      return [
        answer.status,
        answer.status === 200 ? ((await answer.json()) as { data: unknown }).data : null,
      ];
    };
    expect(await get(orgOwner)).toEqual([200, { floor_months: floor }]);
    expect(await get(admin)).toEqual([200, { floor_months: floor }]);
    // A refusal reads as a missing organization, so a member learns nothing about the floor or the organization.
    expect([(await get(member))[0], (await get(owner))[0]]).toEqual([404, 404]);
  });
});

const leafExists = (month: string) =>
  fx.admin(
    async (a) =>
      (await a.query("SELECT to_regclass($1) AS found", [`app.audit_logs_${month.replace("-", "_")}`]))
        .rows[0].found !== null,
  );
const objectLeft = async (store: HeadStore, key: string) => (await store.read(key)) !== "";

describe("purge_expired and the head objects", () => {
  it("keeps a leaf while a workspace holds a longer window, drops it once none does, and deletes its head objects after", async () => {
    const [keys, store] = [signingEnv(), await headStore()];
    const longWs = await seedWorkspace(fx, org);
    const old = isoDay(1_000);
    const kept = isoDay(400);
    const closeNow = () =>
      closeAuditHeads({ pool: fx.db.pool("worker"), storage: store.storage, env: keys.env, now: new Date() });
    await fx.admin((a) => seedChainDay(a, { workspace: longWs, organization: org, day: old, rows: 2 }));
    await closeNow();
    await fx.admin((a) => seedChainDay(a, { workspace: longWs, organization: org, day: kept, rows: 2 }));
    await closeNow();
    const [oldKey, keptKey] = store.written as [string, string];
    expect(await objectLeft(store, oldKey)).toBe(true);

    const fresh = await signedUser(fx, "retention-purge-owner");
    await addOrganizationMember(fx, org, fresh.id, "owner");
    expect((await put(FLOOR(org), fresh, { months: 12 })).status).toBe(200);
    expect((await put(RETENTION(longWs), fresh, { months: 84 })).status).toBe(200);
    const logger = createLogger({ secrets: [], stream: { write: () => undefined } });
    await purgeExpired(fx.db.pool("worker"), "audit_logs", logger, store.storage);
    expect(await leafExists(old.slice(0, 7))).toBe(true);
    expect(await objectLeft(store, oldKey)).toBe(true);

    for (const id of [longWs, ws]) expect((await put(RETENTION(id), fresh, { months: 24 })).status).toBe(200);
    await purgeExpired(fx.db.pool("worker"), "audit_logs", logger, store.storage);
    expect(await leafExists(old.slice(0, 7))).toBe(false);
    expect(await leafExists(kept.slice(0, 7))).toBe(true);
    expect(await objectLeft(store, oldKey)).toBe(false);
    expect(await objectLeft(store, keptKey)).toBe(true);
    const heads = await fx.admin((a) =>
      a.query(
        "SELECT day::text FROM app.audit_heads WHERE workspace_id = $1 AND day <= $2::date ORDER BY day",
        [longWs, isoDay(2)],
      ),
    );
    expect(heads.rows.map((row) => row.day)).toEqual([kept]);
    await store.drop();
  });
});

describe("the sweep of head objects", () => {
  it("deletes a head object a failed delete left behind on the next run, and keeps one inside the window whose head is gone, with or without rows", async () => {
    const [keys, store] = [signingEnv(), await headStore()];
    const lonely = await seedWorkspace(fx, org);
    const [old, inside] = [isoDay(1_100), isoDay(300)];
    const worker = fx.db.pool("worker");
    const logger = createLogger({ secrets: [], stream: { write: () => undefined } });
    for (const day of [old, inside]) {
      await fx.admin((a) => seedChainDay(a, { workspace: lonely, organization: org, day, rows: 2 }));
      await closeAuditHeads({ pool: worker, storage: store.storage, env: keys.env, now: new Date() });
    }
    const [oldKey, insideKey] = store.written as [string, string];
    await fx.admin((a) =>
      a.query("DELETE FROM app.audit_heads WHERE workspace_id = $1 AND day = $2::date", [lonely, inside]),
    );
    const down: StorageDriver = {
      ...store.storage,
      delete: async () => {
        throw new StorageError("failed");
      },
    };
    await expect(purgeExpired(worker, "audit_logs", logger, down)).rejects.toBeDefined();
    expect(await leafExists(old.slice(0, 7))).toBe(false);
    expect(await objectLeft(store, oldKey)).toBe(true);

    const evidenceKey = headObjectKey(lonely, isoDay(200));
    await store.storage.put(evidenceKey, bodyOf("{}"), 4_096);

    await purgeExpired(worker, "audit_logs", logger, store.storage);
    expect(await objectLeft(store, oldKey)).toBe(false);
    expect(await objectLeft(store, insideKey)).toBe(true);
    expect(await objectLeft(store, evidenceKey)).toBe(true);
    await store.drop();
  });
});
