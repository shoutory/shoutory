import { randomUUID } from "node:crypto";
import type { StorageDriver } from "@shoutory/core/storage";
import { withSystem } from "@shoutory/db/context/system";
import { createAppPool } from "@shoutory/db/pool";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sweepAccessEntries } from "../../src/jobs/access-ledger.js";
import { ledgerHandler, runErasures, sweepLedger } from "../../src/jobs/erasure.js";
import { runExport, runExportSweep, sweepExports } from "../../src/jobs/export.js";
import { runPurgeJob, runPurges } from "../../src/jobs/purge.js";
import { bodyOf, type HeadStore, headStore } from "../support/audit-seed.js";
import { goodPicture, serve } from "../support/picture-net.js";
import { type Pictured, picturedProvider } from "../support/pictured-connect.js";
import { addWorkspaceMember, seedOrganization, seedWorkspace, signedUser } from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

let fx: Fixture;
let store: HeadStore;
let org: string;
let owner: { id: string; cookie: string };
const CANARY = "canary-lifecycle-secret-0000001";
const DAY = 24 * 3600 * 1000;
const later = (days: number) => new Date(Date.now() + days * DAY);
const worker = () => fx.db.pool("worker");

let pictured: Pictured;

beforeAll(async () => {
  store = await headStore();
  pictured = await picturedProvider();
  fx = await startFixture({ storage: store.storage, ...pictured.options() });
  owner = await signedUser(fx, "lifecycle-owner");
  org = await seedOrganization(fx, owner.id);
}, 60_000);
afterAll(async () => {
  await pictured.close();
  await fx.close();
  await store.drop();
});

const put = (key: string, text = key) => store.storage.put(key, bodyOf(text), 4096);
const keysUnder = async (prefix: string) => (await store.storage.list(prefix, { limit: 1000 })).keys;

async function space(name?: string): Promise<string> {
  const ws = await seedWorkspace(fx, org, name);
  await addWorkspaceMember(fx, ws, owner.id, "owner");
  return ws;
}

async function plantChannelWithCanary(ws: string): Promise<void> {
  await fx.admin(async (a) => {
    const channel = (
      await a.query(
        `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name, connection_state)
         VALUES ($1, 'lifecycle-floor', 'profile', $2, 'lifecycle channel', 'connected') RETURNING id`,
        [ws, randomUUID()],
      )
    ).rows[0].id as string;
    const bytes = Buffer.from(CANARY);
    await a.query(
      `INSERT INTO app.channel_credentials (workspace_id, channel_id, generation, kind, format_version, key_id, iv, ciphertext,
         auth_tag, wrap_iv, wrap_tag, wrapped_dek, access_expires_at, refresh_token_digest)
       VALUES ($1, $2, 1, 'channel_token', 1, 'test-key', $3, $3, $3, $3, $3, $3, now() + interval '1 hour', $4)`,
      [ws, channel, bytes, CANARY],
    );
  });
}

async function requestedExport(ws: string, who = owner.id): Promise<string> {
  const made = await fx.admin((a) =>
    a.query(
      `INSERT INTO app.data_export_jobs (scope, workspace_id, requested_by, state, lease_expires_at, created_at, expires_at)
       VALUES ('workspace', $1, $2, 'queued', now() + interval '10 minutes', now(), now() + interval '7 days') RETURNING id`,
      [ws, who],
    ),
  );
  return made.rows[0].id as string;
}
const rowOf = (id: string) =>
  fx.admin(async (a) => (await a.query("SELECT * FROM app.data_export_jobs WHERE id = $1", [id])).rows[0]);
const exportDeps = (maxBytes?: number) => ({
  pool: worker(),
  storage: store.storage,
  now: new Date(),
  ...(maxBytes === undefined ? {} : { maxBytes }),
});
const textUnder = async (prefix: string) =>
  (await Promise.all((await keysUnder(prefix)).map((key) => store.read(key)))).join("\n");

describe("a workspace export is files of the workspace's own rows, kept for seven days", () => {
  it("writes one file per table and a manifest, holds no secret and no other workspace's row", async () => {
    const mine = await space("lifecycle-export-mine");
    const other = await space("lifecycle-export-other");
    await plantChannelWithCanary(mine);
    const id = await requestedExport(mine);
    await runExport(exportDeps(), { exportId: id, workspaceId: mine });
    const row = await rowOf(id);
    expect(row).toMatchObject({ state: "ready", object_key: `exports/${mine}/${id}/` });
    const keys = await keysUnder(row.object_key);
    expect(keys).toEqual(
      expect.arrayContaining([`${row.object_key}channels.jsonl`, `${row.object_key}manifest.json`]),
    );
    const text = await textUnder(row.object_key);
    expect(text).toContain("lifecycle-export-mine");
    expect(text).toContain("lifecycle channel");
    expect(text).not.toContain("lifecycle-export-other");
    expect(text).not.toContain(other);
    expect(text).not.toContain(CANARY);
    expect(text).not.toContain(Buffer.from(CANARY).toString("hex"));
    expect(text).not.toContain(Buffer.from(CANARY).toString("base64"));
  });

  it("lists each stored medium in the manifest with its key, size and the authenticated route that serves it", async () => {
    const ws = await space("lifecycle-export-media");
    const asset = randomUUID();
    const key = `ws/${ws}/${asset}/1/original`;
    await fx.admin((a) =>
      a.query(
        `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, source, created_by, state, sha256, byte_size)
         VALUES ($1::uuid, $2, $3, 'kept.png', 'image/png', 'upload', $4, 'ready', sha256($1::text::bytea), 3)`,
        [asset, ws, key, owner.id],
      ),
    );
    const id = await requestedExport(ws);
    await runExport(exportDeps(), { exportId: id, workspaceId: ws });
    const folder = (await rowOf(id)).object_key as string;
    const manifest = JSON.parse(await store.read(`${folder}manifest.json`)) as { media: unknown[] };
    expect(manifest.media).toEqual([
      {
        asset_id: asset,
        object_key: key,
        file_name: "kept.png",
        byte_size: 3,
        path: `/api/v1/workspaces/${ws}/data-exports/${id}/assets/${asset}`,
      },
    ]);
  });

  it("fails with too_large and leaves no file when the files pass the byte cap", async () => {
    const ws = await space();
    const id = await requestedExport(ws);
    await runExport(exportDeps(200), { exportId: id, workspaceId: ws });
    expect(await rowOf(id)).toMatchObject({ state: "failed", reason: "too_large" });
    expect(await keysUnder(`exports/${ws}/`)).toEqual([]);
  });
});

describe("an export job keeps its claim while it writes and loses it safely", () => {
  const leaseOf = async (id: string) => (await rowOf(id)).lease_expires_at.getTime() as number;
  const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

  it("pushes its lease forward between the tables", async () => {
    const ws = await space();
    const id = await requestedExport(ws);
    const seen: number[] = [];
    const watching: StorageDriver = {
      ...store.storage,
      put: async (key, body, max, options) => {
        await sleep(5);
        seen.push(await leaseOf(id));
        return store.storage.put(key, body, max, options);
      },
    };
    await runExport({ ...exportDeps(), storage: watching }, { exportId: id, workspaceId: ws });
    expect(seen.length).toBeGreaterThan(2);
    expect(seen.slice(1).every((lease, at) => lease > (seen[at] as number))).toBe(true);
  });

  it("neither ends the export nor deletes its files when another job took the claim over", async () => {
    const ws = await space();
    const id = await requestedExport(ws);
    let puts = 0;
    const takenOver: StorageDriver = {
      ...store.storage,
      put: async (key, body, max, options) => {
        if (++puts === 2) {
          await fx.admin((a) =>
            a.query(
              "UPDATE app.data_export_jobs SET lease_expires_at = now() - interval '1 minute' WHERE id = $1",
              [id],
            ),
          );
          await withSystem(worker(), "workspace_export", (tx) =>
            tx.query("SELECT * FROM app.workspace_export_claim($1, $2, $3, 600)", [id, ws, new Date()]),
          );
        }
        return store.storage.put(key, body, max, options);
      },
    };
    await runExport({ ...exportDeps(), storage: takenOver }, { exportId: id, workspaceId: ws });
    expect(await rowOf(id)).toMatchObject({ state: "generating", claim_generation: 2 });
    expect((await keysUnder(`exports/${ws}/${id}/`)).length).toBeGreaterThan(0);
  });
});

describe("a failed export leaves nothing behind", () => {
  it("keeps its folder key when the partial files could not be removed, and the sweep removes them later", async () => {
    const ws = await space();
    const id = await requestedExport(ws);
    let puts = 0;
    const broken: StorageDriver = {
      ...store.storage,
      put: async (key, body, max, options) => {
        if (++puts === 3) throw new Error("the store failed on a write");
        return store.storage.put(key, body, max, options);
      },
      delete: async () => {
        throw new Error("the store refuses deletes");
      },
    };
    await expect(
      runExport({ ...exportDeps(), storage: broken }, { exportId: id, workspaceId: ws }),
    ).rejects.toThrow("the store failed on a write");
    const folder = `exports/${ws}/${id}/`;
    expect(await rowOf(id)).toMatchObject({ state: "failed", reason: "failed", object_key: folder });
    expect((await keysUnder(folder)).length).toBeGreaterThan(0);
    await fx.admin((a) =>
      a.query("UPDATE app.data_export_jobs SET expires_at = now() - interval '1 minute' WHERE id = $1", [id]),
    );
    await sweepExports({ pool: worker(), storage: store.storage, now: new Date() });
    expect(await rowOf(id)).toBeUndefined();
    expect(await keysUnder(folder)).toEqual([]);
  });
});

describe("a workspace export is taken again, refused or swept safely", () => {
  it("is taken again after its lease ended, and a claim inside the lease is refused", async () => {
    const ws = await space();
    const id = await requestedExport(ws);
    await fx.admin((a) =>
      a.query(
        "UPDATE app.data_export_jobs SET state = 'generating', lease_expires_at = now() + interval '5 minutes' WHERE id = $1",
        [id],
      ),
    );
    await runExport(exportDeps(), { exportId: id, workspaceId: ws });
    expect((await rowOf(id)).state).toBe("generating");
    await fx.admin((a) =>
      a.query(
        "UPDATE app.data_export_jobs SET lease_expires_at = now() - interval '1 minute' WHERE id = $1",
        [id],
      ),
    );
    await runExport(exportDeps(), { exportId: id, workspaceId: ws });
    expect((await rowOf(id)).state).toBe("ready");
  });

  it("is not built when the person who asked no longer holds data.export", async () => {
    const ws = await space();
    const editor = await signedUser(fx, "lifecycle-editor");
    await addWorkspaceMember(fx, ws, editor.id, "editor");
    const id = await requestedExport(ws, editor.id);
    await runExport(exportDeps(), { exportId: id, workspaceId: ws });
    expect(await rowOf(id)).toMatchObject({ state: "failed", reason: "not_permitted" });
    expect(await keysUnder(`exports/${ws}/`)).toEqual([]);
  });
});

describe("an export that has expired is swept", () => {
  it("is swept after its seven days: the files first, then the row", async () => {
    const ws = await space();
    const id = await requestedExport(ws);
    await runExport(exportDeps(), { exportId: id, workspaceId: ws });
    await fx.admin((a) =>
      a.query("UPDATE app.data_export_jobs SET expires_at = now() - interval '1 minute' WHERE id = $1", [id]),
    );
    const failing: StorageDriver = {
      ...store.storage,
      delete: async () => {
        throw new Error("the store is down");
      },
    };
    await expect(sweepExports({ pool: worker(), storage: failing, now: new Date() })).rejects.toThrow(
      "the store is down",
    );
    expect(await rowOf(id)).toBeDefined();
    expect((await keysUnder(`exports/${ws}/`)).length).toBeGreaterThan(0);
    await sweepExports({ pool: worker(), storage: store.storage, now: new Date() });
    expect(await rowOf(id)).toBeUndefined();
    expect(await keysUnder(`exports/${ws}/`)).toEqual([]);
  });

  it("is still deleted at day seven after the person who asked for it was erased", async () => {
    const ws = await space();
    const asker = await signedUser(fx, "lifecycle-asker");
    await addWorkspaceMember(fx, ws, asker.id, "admin");
    const id = await requestedExport(ws, asker.id);
    await runExport(exportDeps(), { exportId: id, workspaceId: ws });
    expect(await rowOf(id)).toMatchObject({ state: "ready" });
    await fx.admin(async (a) => {
      await a.query("DELETE FROM app.workspace_members WHERE user_id = $1", [asker.id]);
      await a.query('DELETE FROM auth."user" WHERE id = $1', [asker.id]);
    });
    expect(await rowOf(id)).toMatchObject({ requested_by: null });
    await fx.admin((a) =>
      a.query("UPDATE app.data_export_jobs SET expires_at = now() - interval '1 minute' WHERE id = $1", [id]),
    );
    await sweepExports({ pool: worker(), storage: store.storage, now: new Date() });
    expect(await rowOf(id)).toBeUndefined();
    expect(await keysUnder(`exports/${ws}/`)).toEqual([]);
  });
});

async function queuedErasure(email: string) {
  const user = await signedUser(fx, email);
  await fx.admin((a) =>
    a.query(
      `INSERT INTO app.erasure_requests (subject_kind, subject_id, requested_by, subject_hmac, state, created_at)
       VALUES ('user', $1, $1, $2, 'queued', now())`,
      [user.id, Buffer.alloc(32, 7)],
    ),
  );
  return user;
}
const userExists = async (id: string) =>
  (await fx.admin((a) => a.query('SELECT 1 FROM auth."user" WHERE id = $1', [id]))).rowCount === 1;
const ledgerIds = async () =>
  (await fx.admin((a) => a.query("SELECT id FROM app.erasure_ledger ORDER BY id"))).rows.map(
    (row) => row.id as string,
  );

const written = {
  id: "e",
  type: "erasure.ledger_written",
  workspaceId: null,
  attempts: 0,
  createdAt: new Date().toISOString(),
};

describe("an erasure removes the person's objects before their rows and records the ledger object", () => {
  it("deletes every object under the person's folders, then the person, and writes the ledger object once", async () => {
    const user = await queuedErasure("lifecycle-erased-1");
    await put(`users/${user.id}/avatar.webp`);
    await put(`exports/users/${user.id}/abc/data.json`);
    await put("users/someone-else/avatar.webp");
    const before = await ledgerIds();
    // A change of the sign-in address the person asked for and never confirmed.
    await fx.admin((a) =>
      a.query(
        `INSERT INTO auth.verification (identifier, value, expires_at)
         VALUES ('email-change:' || $1::text, '{}', now() + interval '1 hour')`,
        [user.id],
      ),
    );
    expect(
      await runErasures({ pool: worker(), storage: store.storage, ledger: store.storage, now: new Date() }),
    ).toBe(1);
    expect(await userExists(user.id)).toBe(false);
    const pending = await fx.admin((a) =>
      a.query("SELECT 1 FROM auth.verification WHERE identifier = 'email-change:' || $1::text", [user.id]),
    );
    expect(pending.rowCount).toBe(0);
    expect(await keysUnder(`users/${user.id}/`)).toEqual([]);
    expect(await keysUnder(`exports/users/${user.id}/`)).toEqual([]);
    expect(await keysUnder("users/someone-else/")).toEqual(["users/someone-else/avatar.webp"]);
    const added = (await ledgerIds()).filter((id) => !before.includes(id));
    expect(added).toHaveLength(1);

    const handle = ledgerHandler({ pool: worker(), storage: store.storage });
    const event = {
      id: "e",
      type: "erasure.ledger_written",
      workspaceId: null,
      payload: { ledger_id: added[0] },
      attempts: 0,
      createdAt: new Date().toISOString(),
    };
    await handle(event, new AbortController().signal);
    await handle(event, new AbortController().signal);
    const object = JSON.parse(await store.read(`erasure-ledger/${added[0]}.json`));
    expect(object).toEqual({
      kind: "person",
      subject_key_hmac: Buffer.alloc(32, 7).toString("hex"),
      at: expect.any(String),
    });
    expect(JSON.stringify(object)).not.toContain(user.id);
  });
});

describe("the ledger object of an erasure is written until it exists", () => {
  it("retries a failed write of the ledger object until it is written, and the sweep writes a row that has none", async () => {
    const user = await queuedErasure("lifecycle-erased-2");
    await runErasures({ pool: worker(), storage: store.storage, ledger: store.storage, now: new Date() });
    const [id] = (await ledgerIds()).slice(-1);
    const down: StorageDriver = {
      ...store.storage,
      put: async () => {
        throw new Error("the store is down");
      },
    };
    const event = {
      id: "e",
      type: "erasure.ledger_written",
      workspaceId: null,
      payload: { ledger_id: id },
      attempts: 0,
      createdAt: new Date().toISOString(),
    };
    await expect(
      ledgerHandler({ pool: worker(), storage: down })(event, new AbortController().signal),
    ).rejects.toThrow("the store is down");
    expect(await store.read(`erasure-ledger/${id}.json`)).toBe("");
    expect(await userExists(user.id)).toBe(false);
    await fx.admin((a) =>
      a.query("UPDATE app.erasure_ledger SET created_at = now() - interval '1 hour' WHERE id = $1", [id]),
    );
    expect(
      await sweepLedger({ pool: worker(), storage: store.storage, now: new Date() }),
    ).toBeGreaterThanOrEqual(1);
    expect(await keysUnder("erasure-ledger/")).toContain(`erasure-ledger/${id}.json`);
  });

  it("deletes an access entry older than 35 days and keeps a younger one", async () => {
    const day = 86_400_000;
    const entry = (age: number) => `access-ledger/${Date.now() - age * day}-${randomUUID()}.json`;
    const [old, young] = [entry(36), entry(34)];
    for (const key of [old, young]) await store.storage.put(key, new Blob(["{}"]).stream(), 8);
    await sweepAccessEntries(store.storage, new Date());
    const kept = await keysUnder("access-ledger/");
    expect([kept.includes(old), kept.includes(young)]).toEqual([false, true]);
  });

  it("an export sweep that fails still deletes the old access entries", async () => {
    const old = `access-ledger/${Date.now() - 36 * DAY}-${randomUUID()}.json`;
    await store.storage.put(old, new Blob(["{}"]).stream(), 8);
    // Nothing listens there, so the exports cannot be read.
    const down = createAppPool("postgresql://nobody@127.0.0.1:1/none", () => undefined);
    try {
      const deps = { pool: down, storage: store.storage, ledger: store.storage, now: new Date() };
      await expect(runExportSweep(deps)).rejects.toThrow();
      expect(await keysUnder("access-ledger/")).not.toContain(old);
    } finally {
      await down.end();
    }
  });
});

// A store that fails for every key that holds the marker, and works for the rest.
const failingFor = (marker: () => string): StorageDriver => ({
  ...store.storage,
  put: (key, body, maxBytes, options) =>
    key.includes(marker())
      ? Promise.reject(new Error("the store refuses this one"))
      : store.storage.put(key, body, maxBytes, options),
  list: (prefix, options) =>
    prefix.includes(marker())
      ? Promise.reject(new Error("the store refuses this one"))
      : store.storage.list(prefix, options),
});

describe("one erasure that cannot be done does not hold back the next (floor)", () => {
  it("erases the next person when the first one's files cannot be removed, and reports the failure", async () => {
    const stuck = await queuedErasure("lifecycle-stuck-1");
    const next = await queuedErasure("lifecycle-stuck-2");

    const storage = failingFor(() => stuck.id);
    const run = runErasures({ pool: worker(), storage, ledger: store.storage, now: new Date() });

    await expect(run).rejects.toThrow();
    expect([await userExists(stuck.id), await userExists(next.id)]).toEqual([true, false]);
    await runErasures({ pool: worker(), storage: store.storage, ledger: store.storage, now: new Date() });
    expect(await userExists(stuck.id)).toBe(false);
  });
});

describe("a whole batch of erasures that cannot be done (floor)", () => {
  it("reaches the person behind a full batch of erasures that fail, and writes their ledger object", async () => {
    const stuck: string[] = [];
    for (let n = 0; n < 50; n++) stuck.push((await queuedErasure(`lifecycle-batch-${n}`)).id);
    const next = await queuedErasure("lifecycle-batch-next");
    const before = await ledgerIds();
    const refusing: StorageDriver = {
      ...store.storage,
      list: (prefix, options) =>
        stuck.some((id) => prefix.includes(id))
          ? Promise.reject(new Error("the store refuses this one"))
          : store.storage.list(prefix, options),
    };

    const run = runErasures({ pool: worker(), storage: refusing, ledger: store.storage, now: new Date() });

    await expect(run).rejects.toThrow("50 of erasures failed");
    expect(await userExists(next.id)).toBe(false);
    const added = (await ledgerIds()).filter((id) => !before.includes(id));
    expect(added).toHaveLength(1);
    await ledgerHandler({ pool: worker(), storage: store.storage })(
      { ...written, payload: { ledger_id: added[0] } },
      new AbortController().signal,
    );
    expect(await keysUnder("erasure-ledger/")).toContain(`erasure-ledger/${added[0]}.json`);
    await runErasures({ pool: worker(), storage: store.storage, ledger: store.storage, now: new Date() });
  }, 60_000);
});

describe("a ledger object that cannot be written (floor)", () => {
  it("writes the next ledger object when the oldest one cannot be written, and reports the failure", async () => {
    const before = await ledgerIds();
    await queuedErasure("lifecycle-stuck-3");
    await runErasures({ pool: worker(), storage: store.storage, ledger: store.storage, now: new Date() });
    await queuedErasure("lifecycle-stuck-4");
    await runErasures({ pool: worker(), storage: store.storage, ledger: store.storage, now: new Date() });
    const [oldest, newer] = (await ledgerIds()).filter((id) => !before.includes(id));
    await fx.admin((a) =>
      a.query(
        `UPDATE app.erasure_ledger SET created_at = now() - CASE WHEN id = $1 THEN interval '2 hours'
           ELSE interval '1 hour' END WHERE id = ANY ($2::uuid[])`,
        [oldest, [oldest, newer]],
      ),
    );

    const sweep = sweepLedger({ pool: worker(), storage: failingFor(() => String(oldest)), now: new Date() });

    await expect(sweep).rejects.toThrow();
    expect(await keysUnder("erasure-ledger/")).toContain(`erasure-ledger/${newer}.json`);
    expect(await keysUnder("erasure-ledger/")).not.toContain(`erasure-ledger/${oldest}.json`);
  });
});

async function inGrace(): Promise<string> {
  const ws = await space();
  await fx.admin(async (a) => {
    await a.query("INSERT INTO app.workspace_key_salts (workspace_id, salt) VALUES ($1, $2)", [
      ws,
      Buffer.alloc(32, 3),
    ]);
    await a.query(
      "UPDATE app.workspaces SET deletion_requested_at = now() - interval '31 days', archived_at = now() - interval '31 days' WHERE id = $1",
      [ws],
    );
  });
  await put(`ws/${ws}/media/one.bin`);
  await put(`exports/${ws}/x/table.jsonl`);
  return ws;
}
const exists = async (ws: string) =>
  (await fx.admin((a) => a.query("SELECT 1 FROM app.workspaces WHERE id = $1", [ws]))).rowCount === 1;
const saltExists = async (ws: string) =>
  (await fx.admin((a) => a.query("SELECT 1 FROM app.workspace_key_salts WHERE workspace_id = $1", [ws])))
    .rowCount === 1;

const unwritableLedger = (): StorageDriver => ({
  ...store.storage,
  put: async () => {
    throw new Error("the ledger folder cannot be written");
  },
});

describe("a ledger that cannot be written stops the loss before it starts (floor)", () => {
  it("keeps the person and their files, though the media storage works", async () => {
    const user = await queuedErasure("lifecycle-no-ledger");
    await put(`users/${user.id}/avatar.webp`);
    const deps = { pool: worker(), storage: store.storage, ledger: unwritableLedger(), now: new Date() };

    await Promise.allSettled([runErasures(deps)]);

    expect(await userExists(user.id)).toBe(true);
    expect(await keysUnder(`users/${user.id}/`)).toEqual([`users/${user.id}/avatar.webp`]);
    await runErasures({ ...deps, ledger: store.storage });
    expect(await userExists(user.id)).toBe(false);
  });

  it("leaves nothing under the ledger's folder that a replay could read as an entry", async () => {
    await queuedErasure("lifecycle-trial");
    await runErasures({ pool: worker(), storage: store.storage, ledger: store.storage, now: new Date() });
    const entries = await keysUnder("erasure-ledger/");
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.filter((key) => !/^erasure-ledger\/[0-9a-f-]{36}\.json$/.test(key))).toEqual([]);
  });

  it("revokes no token and removes no file or row of a workspace that is due", async () => {
    const ws = await inGrace();
    const revoked: string[] = [];
    const revoke = async (id: string) => revoked.push(id) > 0;
    const ledger = unwritableLedger();
    const deps = { pool: worker(), storage: store.storage, ledger, now: new Date(), revoke };

    await Promise.allSettled([runPurges(deps)]);

    expect(revoked).not.toContain(ws);
    expect([await exists(ws), await saltExists(ws)]).toEqual([true, true]);
    expect(await keysUnder(`ws/${ws}/`)).toEqual([`ws/${ws}/media/one.bin`]);
    await runPurges({ ...deps, ledger: store.storage });
    expect(await exists(ws)).toBe(false);
  });
});

const purgeNow = () => ({ pool: worker(), storage: store.storage, ledger: store.storage, now: new Date() });

describe("a purge deletes objects before rows and resumes after a stop", () => {
  it("removes the workspace's objects, rows and salt and leaves another workspace's objects alone", async () => {
    const ws = await inGrace();
    const other = await space();
    await put(`ws/${other}/media/kept.bin`);
    const counts = await runPurges(purgeNow());
    expect(counts.purged).toBeGreaterThanOrEqual(1);
    expect(await exists(ws)).toBe(false);
    expect(await saltExists(ws)).toBe(false);
    expect(await keysUnder(`ws/${ws}/`)).toEqual([]);
    expect(await keysUnder(`exports/${ws}/`)).toEqual([]);
    expect(await keysUnder(`ws/${other}/`)).toEqual([`ws/${other}/media/kept.bin`]);
  });

  it("keeps the rows and the salt when the store stops midway, and a second run finishes", async () => {
    const ws = await inGrace();
    let calls = 0;
    const flaky: StorageDriver = {
      ...store.storage,
      delete: async (key) => {
        if (++calls === 2) throw new Error("the store is down");
        return store.storage.delete(key);
      },
    };
    const stopped = await runPurges({
      pool: worker(),
      storage: flaky,
      ledger: store.storage,
      now: new Date(),
    });
    expect(stopped.failed).toBeGreaterThanOrEqual(1);
    expect(await exists(ws)).toBe(true);
    expect(await saltExists(ws)).toBe(true);
    await runPurges({ pool: worker(), storage: store.storage, ledger: store.storage, now: new Date() });
    expect(await exists(ws)).toBe(false);
    expect(await keysUnder(`ws/${ws}/`)).toEqual([]);
  });

  it("goes on to the next subject when one throws, and counts the failure", async () => {
    const first = await inGrace();
    const second = await inGrace();
    const revoke = async (id: string) => {
      if (id === first) throw new Error("the provider call blew up");
      return true;
    };
    const counts = await runPurges({
      pool: worker(),
      storage: store.storage,
      ledger: store.storage,
      now: new Date(),
      revoke,
    });
    expect(counts.failed).toBe(1);
    expect(await exists(first)).toBe(true);
    expect(await exists(second)).toBe(false);
  });
});

describe("a purge removes what the workspace registered", () => {
  it("removes its own apps", async () => {
    const ws = await inGrace();
    const app = `lifecycle-app-${ws}`;
    await fx.admin((a) =>
      a.query(
        `INSERT INTO auth.oauth_client (client_id, redirect_uris, registration_kind, reference_id)
         VALUES ($1, '{https://client.example.test/callback}', 'k08', $2)`,
        [app, ws],
      ),
    );
    await runPurges(purgeNow());
    expect(await exists(ws)).toBe(false);
    const left = await fx.admin((a) =>
      a.query("SELECT 1 FROM auth.oauth_client WHERE client_id = $1", [app]),
    );
    expect(left.rowCount).toBe(0);
  });
});

describe("the purge job ends with an error when a subject failed", () => {
  it("runs every subject, then names the number that failed, and ends quietly when none did", async () => {
    const first = await inGrace();
    const second = await inGrace();
    const revoke = async (id: string) => {
      if (id === first) throw new Error("the provider call blew up");
      return true;
    };
    const deps = { pool: worker(), storage: store.storage, ledger: store.storage, now: new Date(), revoke };
    await expect(runPurgeJob(deps)).rejects.toThrow("1 purge failed");
    expect(await exists(second)).toBe(false);
    await expect(runPurgeJob({ ...deps, revoke: async () => true })).resolves.toBeUndefined();
    expect(await exists(first)).toBe(false);
  });
});

describe("a purge that is not ready keeps everything", () => {
  it("keeps the salt while a token revoke is pending and purges once it settles", async () => {
    const ws = await inGrace();
    const pending = {
      pool: worker(),
      storage: store.storage,
      ledger: store.storage,
      now: new Date(),
      revoke: async () => false,
    };
    const counts = await runPurges(pending);
    expect(counts.revoke_pending).toBeGreaterThanOrEqual(1);
    expect(await saltExists(ws)).toBe(true);
    expect(await keysUnder(`ws/${ws}/`)).not.toEqual([]);
    await runPurges({ ...pending, revoke: async () => true });
    expect(await exists(ws)).toBe(false);
    expect(await saltExists(ws)).toBe(false);
  });

  it("is not due before the thirty days end", async () => {
    const ws = await space();
    await fx.admin((a) =>
      a.query("UPDATE app.workspaces SET deletion_requested_at = $2, archived_at = $2 WHERE id = $1", [
        ws,
        later(-29),
      ]),
    );
    await runPurges({ pool: worker(), storage: store.storage, ledger: store.storage, now: new Date() });
    expect(await exists(ws)).toBe(true);
  });
});

const bytesAt = async (key: string) => {
  const stream = await store.storage.get(key);
  return stream === null ? null : Buffer.from(await new Response(stream).arrayBuffer());
};

/** A workspace with one channel connected for real, and where its kept picture lies. */
async function pictureSpace() {
  const ws = await space();
  pictured.net.answer("/good.png", serve(await goodPicture(), "image/png"));
  const { channel } = await pictured.connect(fx, owner.cookie, ws, pictured.net.url("/good.png"));
  expect(pictured.net.asked).toContain("/good.png");
  const found = await fx.admin((a) =>
    a.query("SELECT picture_key FROM app.channels WHERE id = $1", [channel]),
  );
  const key = found.rows[0].picture_key as string;
  const picture = await bytesAt(key);
  expect(picture?.length ?? 0).toBeGreaterThan(0);
  return { ws, key, picture: picture as Buffer };
}

const deletedLongAgo = (ws: string) =>
  fx.admin((a) =>
    a.query(
      `UPDATE app.workspaces SET deletion_requested_at = now() - interval '31 days',
         archived_at = now() - interval '31 days' WHERE id = $1`,
      [ws],
    ),
  );

describe("a channel's picture is in its export and gone with its erasure", () => {
  it("leaves with the workspace's export and ends with the workspace's purge", async () => {
    const mine = await pictureSpace();
    const other = await pictureSpace();
    const id = await requestedExport(mine.ws);
    await runExport(exportDeps(), { exportId: id, workspaceId: mine.ws });
    const folder = (await rowOf(id)).object_key as string;
    const files = await Promise.all((await keysUnder(folder)).map(bytesAt));
    expect(files.some((file) => file?.equals(mine.picture))).toBe(true);
    await deletedLongAgo(mine.ws);
    await runPurges(purgeNow());
    expect(await bytesAt(mine.key)).toBeNull();
    expect(await bytesAt(other.key)).toEqual(other.picture);
  }, 60_000);
});
