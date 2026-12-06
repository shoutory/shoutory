import type { StorageDriver } from "@shoutory/core/storage";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runAuditExport, sweepAuditExports } from "../../src/jobs/audit-export.js";
import { ensureLeaf, forms, type HeadStore, headStore, isoDay, seedChainDay } from "../support/audit-seed.js";
import { addWorkspaceMember, seedOrganization, seedWorkspace, signedUser } from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

type User = { id: string; cookie: string };

let fx: Fixture;
let store: HeadStore;
let clock = Date.now();
let org: string;
let ws: string;
let owner: User;

const DAY = isoDay(1);
const CANARY = "export-canary-metadata-value";
const TOKEN = "export-canary-token-value";
const IP_HMAC = Buffer.from("0123456789abcdef0123456789abcdef", "utf8");

const base = (id: string) => `/api/v1/workspaces/${id}/audit-exports`;
const request = (id: string, who: User, body: unknown = { from: DAY, to: DAY }) =>
  fx.request(base(id), { method: "POST", headers: { cookie: who.cookie }, body });
const get = (path: string, who: User) => fx.request(path, { headers: { cookie: who.cookie } });
interface Body {
  data: { id: string; state: string; reason?: string };
  error?: { code: string };
}
const json = async (answer: Response) => (await answer.json()) as Body;
const codeOf = async (answer: Response) => (await json(answer)).error?.code;
const run = (exportId: string, workspaceId = ws) =>
  runAuditExport(
    { pool: fx.db.pool("worker"), storage: store.storage, now: new Date(clock) },
    { exportId, workspaceId },
  );
const requested = async (who = owner, id = ws): Promise<string> => {
  const answer = await request(id, who);
  expect(answer.status).toBe(201);
  return (await json(answer)).data.id;
};
const space = async (): Promise<string> => {
  const id = await seedWorkspace(fx, org);
  await addWorkspaceMember(fx, id, owner.id, "owner");
  return id;
};
const reader = async (role: string, id = ws) => {
  const user = await signedUser(fx, `export-${role}`);
  await addWorkspaceMember(fx, id, user.id, role);
  return user;
};

beforeAll(async () => {
  store = await headStore();
  fx = await startFixture({ storage: store.storage, now: () => clock });
  owner = await signedUser(fx, "export-owner");
  org = await seedOrganization(fx, owner.id);
  ws = await seedWorkspace(fx, org);
  await addWorkspaceMember(fx, ws, owner.id, "owner");
  await fx.admin((a) =>
    seedChainDay(a, {
      workspace: ws,
      organization: org,
      day: DAY,
      rows: 3,
      ipHmac: IP_HMAC,
      metadata: { unlisted_key: CANARY, token: TOKEN, authorization: TOKEN },
    }),
  );
}, 60_000);
afterAll(async () => {
  await fx.close();
  await store.drop();
});

describe("requesting an export", () => {
  it("needs a recent step-up, and a refused request holds no slot", async () => {
    const id = await space();
    const user = await reader("admin", id);
    await fx.admin((a) =>
      a.query("UPDATE app.session_step_ups SET at = at - interval '11 minutes' WHERE user_id = $1", [
        user.id,
      ]),
    );
    const refused = await request(id, user);
    expect([refused.status, await codeOf(refused)]).toEqual([403, "step_up_required"]);
    const fresh = await reader("admin", id);
    expect((await request(id, fresh)).status).toBe(201);
  });

  it("allows one export in flight per workspace, and a stuck one stops holding the slot when its lease ends", async () => {
    const other = await space();
    const first = await requested(owner, other);
    const second = await request(other, owner);
    expect([second.status, await codeOf(second)]).toEqual([409, "conflict"]);

    clock += 24 * 3_600_000;
    const later = await signedUser(fx, "export-later");
    await addWorkspaceMember(fx, other, later.id, "admin");
    const recovered = await request(other, later);
    expect(recovered.status).toBe(201);
    expect((await json(await get(`${base(other)}/${first}`, later))).data.state).toBe("failed");
    clock = Date.now();
  });
});

describe("the bounds of an export request", () => {
  it.each([
    ["a range of 367 days", { from: isoDay(367), to: isoDay(1) }],
    ["a reversed range", { from: isoDay(1), to: isoDay(3) }],
    ["a day before the retention cut-off", { from: isoDay(900), to: isoDay(899) }],
    ["a range that is not dates", { from: "yesterday", to: "today" }],
    [
      "a workspace id in the body",
      { from: DAY, to: DAY, workspace_id: "01a24868-b879-7dcf-9002-993c3cf6b5b7" },
    ],
  ])("%s is refused with 400 and no export", async (_label, body) => {
    const id = await space();
    const refused = await request(id, owner, body);
    expect([refused.status, await codeOf(refused)]).toEqual([400, "validation_failed"]);
    expect((await request(id, owner)).status).toBe(201);
  });

  it("a range holding more than 250,000 rows is refused with limit_reached", async () => {
    const big = await seedWorkspace(fx, org);
    const day = isoDay(2);
    await fx.admin(async (a) => {
      await ensureLeaf(a, day);
      await a.query(
        `INSERT INTO app.audit_logs (id, at, workspace_id, organization_id, actor_kind, actor_ref, action, resource_kind,
           resource_id, request_id, metadata, prev_hash, hash)
         SELECT uuidv7(), $2::date + n * interval '100 microseconds', $1::uuid, $3::uuid, 'user', 'bulk-actor',
           'post.created', 'post', 'bulk-' || n, 'req-bulk', '{}', sha256(n::text::bytea), sha256(n::text::bytea)
         FROM generate_series(1, 250001) AS n`,
        [big, day, org],
      );
    });
    const user = await signedUser(fx, "export-big");
    await addWorkspaceMember(fx, big, user.id, "owner");
    const refused = await request(big, user, { from: day, to: day });
    expect([refused.status, await codeOf(refused)]).toEqual([409, "limit_reached"]);
  }, 120_000);
});

describe("the content of the file", () => {
  it("holds the allowlisted columns and no ip digest, hash, token or metadata value outside the allowlist, in the file or the list", async () => {
    const exportId = await requested();
    await run(exportId);
    const status = await json(await get(`${base(ws)}/${exportId}`, owner));
    expect(status.data).toMatchObject({ state: "ready" });
    const download = await get(`${base(ws)}/${exportId}/download`, owner);
    expect(download.status).toBe(200);
    expect(download.headers.get("cache-control")).toContain("no-store");
    expect(download.headers.get("content-disposition")).toMatch(/^attachment/);
    const bytes = new Uint8Array(await download.clone().arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const file = await download.text();
    const list = JSON.stringify(await json(await get(`/api/v1/workspaces/${ws}/audit-logs`, owner)));
    expect(file).toContain("post.created");
    const hashes = await fx.admin(
      async (a) =>
        (
          await a.query(
            "SELECT encode(hash, 'hex') AS h, encode(prev_hash, 'hex') AS p FROM app.audit_logs WHERE workspace_id = $1",
            [ws],
          )
        ).rows,
    );
    const secrets = [
      CANARY,
      TOKEN,
      IP_HMAC.toString("hex"),
      IP_HMAC.toString("base64"),
      ...hashes.flatMap((row) => [row.h as string, row.p as string]),
    ];
    for (const text of [file, list]) {
      for (const secret of secrets) for (const form of forms(secret)) expect(text).not.toContain(form);
    }
  });
});

describe("listing a workspace's exports", () => {
  it("lists them newest first for a reader of the audit log and refuses a role without audit.read", async () => {
    const own = await space();
    const first = await requested(owner, own);
    await run(first, own);
    const second = await requested(owner, own);
    const listed = (await (await get(base(own), owner)).json()) as {
      data: { id: string; state: string; from: string; to: string }[];
    };
    expect(listed.data.map((item) => [item.id, item.state])).toEqual([
      [second, "queued"],
      [first, "ready"],
    ]);
    expect(listed.data[0]).toMatchObject({ from: DAY, to: DAY });
    const viewer = await signedUser(fx, "export-list-viewer");
    await addWorkspaceMember(fx, own, viewer.id, "viewer");
    expect((await get(base(own), viewer)).status).toBe(403);
  });

  it("pages through them with a cursor, newest first, and ends with no cursor", async () => {
    const own = await space();
    const made: string[] = [];
    for (let n = 0; n < 3; n++) {
      made.push(await requested(owner, own));
      if (n < 2) await run(made[n] as string, own);
    }
    type Page = { data: { id: string }[]; meta: { next_cursor: string | null } };
    const first = (await (await get(`${base(own)}?limit=2`, owner)).json()) as Page;
    expect(first.data.map((item) => item.id)).toEqual([made[2], made[1]]);
    expect(first.meta.next_cursor).toBe(made[1]);
    const second = (await (
      await get(`${base(own)}?limit=2&cursor=${first.meta.next_cursor}`, owner)
    ).json()) as Page;
    expect(second.data.map((item) => item.id)).toEqual([made[0]]);
    expect(second.meta.next_cursor).toBeNull();
  });
});

describe("downloading an export", () => {
  it("is downloaded only with audit.read, only inside its workspace, and answers 410 once it has expired", async () => {
    const exportId = await requested(await reader("admin"));
    await run(exportId);
    const url = `${base(ws)}/${exportId}/download`;
    expect((await get(url, await reader("admin"))).status).toBe(200);
    for (const role of ["editor", "approver", "viewer"])
      expect((await get(url, await reader(role))).status).toBe(403);
    const stranger = await signedUser(fx, "export-stranger");
    const elsewhere = await seedWorkspace(fx, await seedOrganization(fx, stranger.id));
    await addWorkspaceMember(fx, elsewhere, stranger.id, "owner");
    expect((await get(url, stranger)).status).toBe(404);
    expect((await get(`${base(elsewhere)}/${exportId}/download`, stranger)).status).toBe(404);

    clock += 8 * 24 * 3_600_000;
    const later = await signedUser(fx, "export-expired");
    await addWorkspaceMember(fx, ws, later.id, "admin");
    expect((await get(url, later)).status).toBe(410);
    expect((await json(await get(`${base(ws)}/${exportId}`, later))).data.state).toBe("expired");
    clock = Date.now();
  });

  it("sends a browser that follows an expired link to the audit page, not a JSON body", async () => {
    const exportId = await requested(await reader("admin"));
    await run(exportId);
    clock += 8 * 24 * 3_600_000;
    const later = await signedUser(fx, "export-expired-page");
    await addWorkspaceMember(fx, ws, later.id, "admin");
    const url = `${base(ws)}/${exportId}/download`;
    const page = await fx.request(url, { headers: { cookie: later.cookie, accept: "text/html" } });
    expect([page.status, page.headers.get("location")]).toEqual([
      303,
      `/w/${ws}/settings/audit?export=expired`,
    ]);
    expect((await get(url, later)).status).toBe(410);
    clock = Date.now();
  });

  it("is not written when the requester lost audit.read before the job ran", async () => {
    const requester = await reader("admin");
    const exportId = await requested(requester);
    await fx.admin((a) =>
      a.query(
        `UPDATE app.workspace_members SET role_id = (SELECT id FROM app.roles WHERE workspace_id IS NULL AND key = 'viewer')
         WHERE workspace_id = $1 AND user_id = $2`,
        [ws, requester.id],
      ),
    );
    const before = store.all.length;
    await run(exportId);
    expect(store.all.length).toBe(before);
    expect((await json(await get(`${base(ws)}/${exportId}`, owner))).data.state).toBe("failed");
  });
});

describe("the end of an export", () => {
  it("a run over its byte cap ends failed with limit_reached and writes no object", async () => {
    const exportId = await requested(await reader("admin"));
    const before = store.all.length;
    await runAuditExport(
      { pool: fx.db.pool("worker"), storage: store.storage, now: new Date(clock), maxBytes: 100 },
      { exportId, workspaceId: ws },
    );
    expect(store.all.length).toBe(before);
    expect((await json(await get(`${base(ws)}/${exportId}`, owner))).data).toMatchObject({
      state: "failed",
      reason: "limit_reached",
    });
  });

  it("expiry deletes the object before the row, and a failing delete leaves the row for the next sweep", async () => {
    const exportId = await requested(await reader("admin"));
    await run(exportId);
    const rowCount = async () =>
      fx.admin(
        async (a) =>
          (await a.query("SELECT count(*)::int AS n FROM app.audit_exports WHERE id = $1", [exportId]))
            .rows[0].n,
      );
    clock += 8 * 24 * 3_600_000;
    const deps = (storage: StorageDriver) => ({ pool: fx.db.pool("worker"), storage, now: new Date(clock) });

    const down: StorageDriver = {
      ...store.storage,
      delete: async () => {
        throw new Error("object store is down");
      },
    };
    await sweepAuditExports(deps(down)).catch(() => undefined);
    expect(await rowCount()).toBe(1);

    const rowsAtDelete: number[] = [];
    const recording: StorageDriver = {
      ...store.storage,
      delete: async (key) => {
        if (key.includes(exportId)) rowsAtDelete.push(await rowCount());
        await store.storage.delete(key);
      },
    };
    await sweepAuditExports(deps(recording));
    expect(rowsAtDelete).toEqual([1]);
    expect(await rowCount()).toBe(0);
    clock = Date.now();
  });
});
