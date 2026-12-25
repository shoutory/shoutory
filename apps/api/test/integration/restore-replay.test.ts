import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SealedSecret } from "@shoutory/core/crypto";
import { EnvKeyProvider } from "@shoutory/core/keys";
import { type StorageDriver, StorageError } from "@shoutory/core/storage";
import { createAppPool } from "@shoutory/db/pool";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { Refusal } from "../../src/errors/refusal.js";
import { pendingEntries, replayLedger } from "../../src/jobs/restore-replay.js";
import { createLogger } from "../../src/logging/logger.js";
import { accessEntry, accessKey } from "../../src/restore/access-entry.js";
import { restoreGuard } from "../../src/restore/guard.js";
import { replayAccess } from "../../src/restore/replay-access.js";
import { bodyOf, type HeadStore, headStore } from "../support/audit-seed.js";
import { testAuth } from "../support/auth.js";
import { addWorkspaceMember, seedOrganization, seedWorkspace, signedUser } from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

let fx: Fixture;
let store: HeadStore;
let founder: { id: string; cookie: string };
let org: string;
const subjectHmac = (id: string): Buffer => createHash("sha256").update(`replay-${id}`).digest();
const deps = () => {
  const stores = { storage: store.storage, ledger: store.storage };
  return { pool: fx.db.pool("worker"), ...stores, subjectHmac, now: new Date() };
};

beforeAll(async () => {
  store = await headStore();
  fx = await startFixture({ storage: store.storage });
  founder = await signedUser(fx, "replay-founder");
  org = await seedOrganization(fx, founder.id);
}, 60_000);
afterAll(async () => {
  await fx.close();
  await store.drop();
});

// The ledger object of an erasure that happened after the backup the database was restored from.
async function ledgerObject(
  kind: "person" | "workspace" | "organization",
  subject: string,
  id: string = randomUUID(),
): Promise<string> {
  const body = JSON.stringify({
    kind,
    subject_key_hmac: subjectHmac(subject).toString("hex"),
    at: new Date().toISOString(),
  });
  await store.storage.put(`erasure-ledger/${id}.json`, bodyOf(body), 4096);
  return id;
}
const one = async (sql: string, params: unknown[]) => (await fx.admin((a) => a.query(sql, params))).rows;
const ledgerRow = async (id: string) =>
  one("SELECT kind, written_at IS NOT NULL AS written FROM app.erasure_ledger WHERE id = $1", [id]);

describe("a restore replays what was erased after the backup", () => {
  it("erases a person again with their objects, records the ledger entry and replays nothing the second time", async () => {
    const user = await signedUser(fx, "replay-person");
    await store.storage.put(`users/${user.id}/avatar.webp`, bodyOf("webp"), 100);
    const ledger = await ledgerObject("person", user.id);
    expect((await pendingEntries(deps())).map((entry) => entry.ledgerId)).toContain(ledger);
    const result = await replayLedger(deps());
    expect(result.failed).toEqual([]);
    expect(await one('SELECT 1 FROM auth."user" WHERE id = $1', [user.id])).toEqual([]);
    expect((await store.storage.list(`users/${user.id}/`, { limit: 10 })).keys).toEqual([]);
    expect(await ledgerRow(ledger)).toEqual([{ kind: "person", written: true }]);
    expect((await pendingEntries(deps())).map((entry) => entry.ledgerId)).not.toContain(ledger);
    expect((await replayLedger(deps())).replayed).toBe(0);
  });
});

describe("a restore replays what a workspace, an organization or a contact lost after the backup", () => {
  it("erases a client contact again", async () => {
    const ws = await seedWorkspace(fx, org);
    await addWorkspaceMember(fx, ws, founder.id, "owner");
    const contact = (
      await one(
        `INSERT INTO app.portal_contacts (workspace_id, email, display_name, locale, status)
         VALUES ($1, 'replayed-client@example.test', 'replayed client', 'en', 'active') RETURNING id`,
        [ws],
      )
    )[0]?.id as string;
    const ledger = await ledgerObject("person", contact);
    expect((await replayLedger(deps())).failed).toEqual([]);
    expect(await one("SELECT 1 FROM app.portal_contacts WHERE id = $1", [contact])).toEqual([]);
    expect(await ledgerRow(ledger)).toEqual([{ kind: "person", written: true }]);
  });

  it("purges a workspace again, objects and rows, and records the entry", async () => {
    const ws = await seedWorkspace(fx, org);
    await addWorkspaceMember(fx, ws, founder.id, "owner");
    await store.storage.put(`ws/${ws}/media/one.bin`, bodyOf("bin"), 100);
    const ledger = await ledgerObject("workspace", ws);
    expect((await replayLedger(deps())).failed).toEqual([]);
    expect(await one("SELECT 1 FROM app.workspaces WHERE id = $1", [ws])).toEqual([]);
    expect((await store.storage.list(`ws/${ws}/`, { limit: 10 })).keys).toEqual([]);
    expect(await ledgerRow(ledger)).toEqual([{ kind: "workspace", written: true }]);
  });

  it("purges an organization again with its workspaces", async () => {
    const lone = await signedUser(fx, "replay-org-owner");
    const gone = await seedOrganization(fx, lone.id);
    const ws = await seedWorkspace(fx, gone);
    await addWorkspaceMember(fx, ws, lone.id, "owner");
    const ledger = await ledgerObject("organization", gone);
    expect((await replayLedger(deps())).failed).toEqual([]);
    expect(await one("SELECT 1 FROM app.organizations WHERE id = $1", [gone])).toEqual([]);
    expect(await one("SELECT 1 FROM app.workspaces WHERE id = $1", [ws])).toEqual([]);
    expect(await ledgerRow(ledger)).toEqual([{ kind: "organization", written: true }]);
  });

  it("records an entry whose subject the backup never held", async () => {
    const unknown = await ledgerObject("person", randomUUID());
    expect((await replayLedger(deps())).failed).toEqual([]);
    expect(await ledgerRow(unknown)).toEqual([{ kind: "person", written: true }]);
  });
});

describe("a replay whose purge takes several batches", () => {
  it("ends with nothing failed and records the entry", async () => {
    const ws = await seedWorkspace(fx, org);
    await addWorkspaceMember(fx, ws, founder.id, "owner");
    await fx.admin((a) =>
      a.query(
        `INSERT INTO app.posts (workspace_id, author_kind, author_id)
         SELECT $1, 'user', $2 FROM generate_series(1, 450)`,
        [ws, founder.id],
      ),
    );
    const ledger = await ledgerObject("workspace", ws);
    expect((await replayLedger(deps())).failed).toEqual([]);
    expect(await one("SELECT 1 FROM app.workspaces WHERE id = $1", [ws])).toEqual([]);
    expect(await ledgerRow(ledger)).toEqual([{ kind: "workspace", written: true }]);
  });
});

describe("a replay of a person who owned a workspace", () => {
  it("erases a person the backup shows as a workspace's sole Owner, and lists the workspace left without an Owner", async () => {
    const owner = await signedUser(fx, "replay-sole");
    const ws = await seedWorkspace(fx, org);
    await addWorkspaceMember(fx, ws, owner.id, "owner");
    const entry = await ledgerObject("person", owner.id);
    const result = await replayLedger(deps());
    expect(result.failed).toEqual([]);
    expect(result.ownerless).toContain(ws);
    expect(await ledgerRow(entry)).toEqual([{ kind: "person", written: true }]);
    expect(await one('SELECT 1 FROM auth."user" WHERE id = $1', [owner.id])).toEqual([]);
    expect(await one("SELECT 1 FROM app.workspaces WHERE id = $1", [ws])).toHaveLength(1);
  });
});

describe("the API refuses traffic until the replay has finished", () => {
  it("answers 503 on a route while an entry is missing from the database, never on the probes, and 200 after", async () => {
    // The entry an earlier test could not replay would hold the traffic back, as it should; it is not this test's.
    for (const key of (await store.storage.list("erasure-ledger/", { limit: 1000 })).keys) {
      await store.storage.delete(key);
    }
    const user = await signedUser(fx, "replay-guard");
    const ledger = await ledgerObject("person", user.id);
    const app = new Hono();
    app.use("*", restoreGuard({ pool: fx.db.pool("app"), ledger: store.storage, checkMs: 0 }));
    app.get("/route", (c) => c.text("ok"));
    app.get("/healthz", (c) => c.text("ok"));
    app.onError((error, c) => c.text(String((error as Error).message), 503));
    expect((await app.request("/route")).status).toBe(503);
    expect((await app.request("/healthz")).status).toBe(200);
    await replayLedger(deps());
    expect(await ledgerRow(ledger)).toHaveLength(1);
    expect((await app.request("/route")).status).toBe(200);
  });
});

const SHELL = "<!doctype html><title>shell</title><script>window.booted = 1;</script>";
let webRoot: string;
beforeAll(async () => {
  webRoot = await mkdtemp(join(tmpdir(), "shoutory-outage-"));
  await mkdir(join(webRoot, "assets"));
  await writeFile(join(webRoot, "index.html"), SHELL);
  await writeFile(join(webRoot, "assets", "x.js"), "export const x = 1;");
});
afterAll(() => rm(webRoot, { recursive: true, force: true }));

interface Condition {
  pool: ReturnType<typeof createAppPool>;
  ledger: StorageDriver;
  end: () => Promise<unknown>;
}

const CONDITIONS: [string, () => Promise<Condition>, "restore" | "database"][] = [
  [
    "the database is down",
    async () => {
      const nowhere = "postgres://shoutory_app:app-test-secret-1@127.0.0.1:1/none";
      const pool = createAppPool(nowhere, () => undefined);
      return { pool, ledger: store.storage, end: () => pool.end() };
    },
    "database",
  ],
  [
    "the record storage cannot be read",
    async () => ({
      pool: fx.db.pool("app"),
      ledger: { ...store.storage, list: () => Promise.reject(new StorageError("failed")) },
      end: async () => undefined,
    }),
    "restore",
  ],
  [
    "the database is a restored copy",
    async () => {
      await one("UPDATE app.restore_state SET holding = true", []);
      return {
        pool: fx.db.pool("app"),
        ledger: store.storage,
        end: () => one("UPDATE app.restore_state SET holding = false", []),
      };
    },
    "restore",
  ],
];

const ADDRESSES: [string, boolean][] = [
  ["/api/v1/instance/signup", false],
  ["/sign-in", true],
  ["/assets/x.js", true],
  ["/llms.txt", false],
];

describe.each(CONDITIONS)("the app while %s", (_when, start, refusal) => {
  it.each(ADDRESSES)("answers %s (a page or its file: %s)", async (path, page) => {
    const condition = await start();
    try {
      const keys = new EnvKeyProvider({
        SHOUTORY_ACTIVE_KEY_ID: "k1",
        SHOUTORY_KEK_K1: Buffer.alloc(32, 1).toString("base64"),
      });
      const logger = createLogger({ secrets: [], stream: { write: () => undefined } });
      const publicOrigin = "https://app.example.test";
      const app = createApp({
        publicOrigin,
        trustedProxies: [],
        pool: condition.pool,
        keys,
        logger,
        auth: testAuth(condition.pool, keys, logger, publicOrigin),
        ledger: condition.ledger,
        webRoot,
      });
      const answer = await app.request(path, {}, { incoming: { socket: { remoteAddress: "192.0.2.7" } } });
      if (page) {
        expect(answer.status).toBe(200);
        return;
      }
      const { error } = (await answer.json()) as {
        error: { message: string; details?: { reason?: string } };
      };
      expect(answer.status).toBe(503);
      if (refusal === "restore") expect(error.details?.reason).toBe("restore");
      else expect(error.details).toBeUndefined();
    } finally {
      await condition.end();
    }
  });
});

// Ledger ids are time ordered, so a later entry sorts after an earlier one.
const orderedId = (n: number) => `0190a000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const keyOf = (id: string) => `erasure-ledger/${id}.json`;

async function guardedApp(list: StorageDriver["list"]) {
  const spy: StorageDriver = { ...store.storage, list };
  const app = new Hono();
  app.use("*", restoreGuard({ pool: fx.db.pool("app"), ledger: spy, checkMs: 0 }));
  app.get("/route", (c) => c.text("ok"));
  app.onError((error, c) =>
    error instanceof Refusal
      ? c.json({ code: error.code, details: error.details }, 503)
      : c.text("defect", 500),
  );
  return app;
}
async function emptyLedgerFolder() {
  for (const key of (await store.storage.list("erasure-ledger/", { limit: 1000 })).keys) {
    await store.storage.delete(key);
  }
}

describe("a replay whose purge throws is not finished", () => {
  it("names the entry and the workspace, records nothing, and finishes once the purge works", async () => {
    const ws = await seedWorkspace(fx, org);
    await addWorkspaceMember(fx, ws, founder.id, "owner");
    const entry = await ledgerObject("workspace", ws);
    const broken = async () => {
      throw new Error("the provider call blew up");
    };
    const result = await replayLedger({ ...deps(), revoke: broken });
    expect(result.failed).toEqual([{ ledgerId: entry, reason: expect.stringContaining(`workspace ${ws}`) }]);
    expect(await ledgerRow(entry)).toEqual([]);
    expect(await one("SELECT 1 FROM app.workspaces WHERE id = $1", [ws])).toHaveLength(1);
    expect((await replayLedger({ ...deps(), revoke: async () => true })).failed).toEqual([]);
    expect(await ledgerRow(entry)).toEqual([{ kind: "workspace", written: true }]);
  });
});

describe("a replay purges with the revoke it is given", () => {
  it("asks about the workspace before the purge deletes it", async () => {
    const ws = await seedWorkspace(fx, org);
    await addWorkspaceMember(fx, ws, founder.id, "owner");
    await ledgerObject("workspace", ws);
    const asked: string[] = [];
    const revoke = async (id: string) => {
      asked.push(id);
      return true;
    };
    expect((await replayLedger({ ...deps(), revoke })).failed).toEqual([]);
    expect(asked).toEqual([ws]);
    expect(await one("SELECT 1 FROM app.workspaces WHERE id = $1", [ws])).toEqual([]);
  });
});

// The copy shows a deletion past its 30 days which was cancelled after the backup: only the access ledger says so.
describe("a replay purges only what a ledger entry names", () => {
  const pepper = new SealedSecret("replay-access-pepper-1");

  // A workspace of the copy with one file, its deletion asked for 31 days ago.
  async function overdue(): Promise<string> {
    const ws = await seedWorkspace(fx, org);
    await addWorkspaceMember(fx, ws, founder.id, "owner");
    await store.storage.put(`ws/${ws}/media/one.bin`, bodyOf("bin"), 100);
    await fx.admin((a) =>
      a.query(
        `UPDATE app.workspaces SET deletion_requested_at = now() - interval '31 days',
           archived_at = now() - interval '31 days' WHERE id = $1`,
        [ws],
      ),
    );
    return ws;
  }

  async function cancelled(ws: string): Promise<void> {
    const facts = {
      at: new Date(),
      action: "workspace.deletion_restored",
      organization_id: org,
      workspace_id: ws,
      resource_kind: "workspace",
      resource_id: ws,
      metadata: {},
    };
    const entry = accessEntry(randomUUID(), facts, pepper);
    await store.storage.put(accessKey(entry), bodyOf(JSON.stringify(entry)), 4096);
  }

  it("leaves a due workspace no entry names to the access replay, which puts its cancel back", async () => {
    const named = await overdue();
    const kept = await overdue();
    await ledgerObject("workspace", named);
    await cancelled(kept);
    expect((await replayLedger(deps())).failed).toEqual([]);
    expect((await replayAccess({ ...deps(), pepper })).failed).toEqual([]);
    expect(await one("SELECT 1 FROM app.workspaces WHERE id = $1", [named])).toEqual([]);
    const left = await one("SELECT deletion_requested_at FROM app.workspaces WHERE id = $1", [kept]);
    expect(left).toEqual([{ deletion_requested_at: null }]);
    expect((await store.storage.list(`ws/${kept}/`, { limit: 10 })).keys).toHaveLength(1);
  });
});

describe("the restore guard reads only what is new and one check at a time", () => {
  it("lists after the last entry it found known, and still catches a newer entry the database lacks", async () => {
    await emptyLedgerFolder();
    const known = await ledgerObject("person", (await signedUser(fx, "guard-known")).id, orderedId(1));
    await replayLedger(deps());
    expect(await ledgerRow(known)).toHaveLength(1);
    const listed: (string | undefined)[] = [];
    const app = await guardedApp((prefix, options) => {
      // The guard also lists the restore numbers; only the erasure entries are counted here.
      if (prefix === "erasure-ledger/") listed.push(options?.after);
      return store.storage.list(prefix, options);
    });
    expect((await app.request("/route")).status).toBe(200);
    await ledgerObject("person", (await signedUser(fx, "guard-new")).id, orderedId(2));
    expect((await app.request("/route")).status).toBe(503);
    expect(listed).toEqual([undefined, keyOf(known)]);
  });

  it("makes one listing for requests that arrive together, and refuses all of them while an entry is missing", async () => {
    await emptyLedgerFolder();
    await ledgerObject("person", (await signedUser(fx, "guard-flight")).id, orderedId(3));
    let lists = 0;
    const app = await guardedApp((prefix, options) => {
      if (prefix === "erasure-ledger/") lists += 1;
      return store.storage.list(prefix, options);
    });
    const answers = await Promise.all(Array.from({ length: 5 }, () => app.request("/route")));
    expect(answers.map((answer) => answer.status)).toEqual([503, 503, 503, 503, 503]);
    expect(lists).toBe(1);
  });

  it("answers 503 with the restore reason, not a defect, when the store cannot be listed", async () => {
    const app = await guardedApp(() => Promise.reject(new StorageError("failed")));
    const answer = await app.request("/route");
    expect([answer.status, await answer.json()]).toEqual([
      503,
      { code: "service_unavailable", details: { reason: "restore" } },
    ]);
  });
});

// Last: a replay that cannot finish leaves its entry behind, which every later replay would report.
// A copy of the database from before a person asked for their own erasure: the account, its own organization and the
// one workspace in it.
async function copyOfAccount(
  ids: { user: string; home: string; ws: string },
  deleting: boolean,
  type = "personal",
) {
  await fx.admin(async (a) => {
    await a.query('INSERT INTO auth."user" (id, name, email, email_verified) VALUES ($1, $2, $3, true)', [
      ids.user,
      "replay-own",
      `${ids.user}@example.test`,
    ]);
    await a.query("INSERT INTO app.organizations (id, name, slug, type) VALUES ($1, $2, $2, $3)", [
      ids.home,
      `own-${ids.home}`,
      type,
    ]);
    await a.query(
      "INSERT INTO app.organization_members (organization_id, user_id, org_role) VALUES ($1, $2, 'owner')",
      [ids.home, ids.user],
    );
    await a.query("INSERT INTO app.workspaces (id, organization_id, name, slug) VALUES ($1, $2, $3, $3)", [
      ids.ws,
      ids.home,
      `own-${ids.ws}`,
    ]);
  });
  await addWorkspaceMember(fx, ids.ws, ids.user, "owner");
  if (deleting) await one("UPDATE app.workspaces SET deletion_requested_at = now() WHERE id = $1", [ids.ws]);
}

describe("a restore of a copy from before a one-person account was erased", () => {
  it.each([
    ["with its workspace in use", false],
    ["with its workspace already in its 30 days", true],
  ])("erases the person and their organization again, however often, %s", async (_label, deleting) => {
    await emptyLedgerFolder();
    const ids = { user: randomUUID(), home: randomUUID(), ws: randomUUID() };
    await ledgerObject("person", ids.user);
    await ledgerObject("organization", ids.home);
    for (let restore = 0; restore < 2; restore++) {
      await fx.admin((a) =>
        a.query("DELETE FROM app.erasure_ledger WHERE subject_hmac = ANY($1)", [
          [subjectHmac(ids.user), subjectHmac(ids.home)],
        ]),
      );
      await copyOfAccount(ids, deleting);
      const result = await replayLedger(deps());
      // The file's one database keeps the ownerless workspaces of earlier rows, so only this one is asked of.
      expect(result.failed).toEqual([]);
      expect(result.ownerless).not.toContain(ids.ws);
      expect(await one('SELECT 1 FROM auth."user" WHERE id = $1', [ids.user])).toEqual([]);
      expect(await one("SELECT 1 FROM app.organizations WHERE id = $1", [ids.home])).toEqual([]);
      expect(await one("SELECT 1 FROM app.workspaces WHERE id = $1", [ids.ws])).toEqual([]);
      expect(
        await one("SELECT DISTINCT kind FROM app.erasure_ledger WHERE subject_hmac = $1", [
          subjectHmac(ids.home),
        ]),
      ).toEqual([{ kind: "organization" }]);
    }
  });

  it.each(["personal", "team"])(
    "erases the person and keeps a %s organization the ledger does not name, reporting its workspace",
    async (type) => {
      await emptyLedgerFolder();
      const ids = { user: randomUUID(), home: randomUUID(), ws: randomUUID() };
      await ledgerObject("person", ids.user);
      await copyOfAccount(ids, false, type);
      const result = await replayLedger(deps());
      expect(result.failed).toEqual([]);
      expect(result.ownerless).toContain(ids.ws);
      expect(await one('SELECT 1 FROM auth."user" WHERE id = $1', [ids.user])).toEqual([]);
      expect(await one("SELECT 1 FROM app.organizations WHERE id = $1", [ids.home])).toHaveLength(1);
      expect(await one("SELECT 1 FROM app.workspaces WHERE id = $1", [ids.ws])).toHaveLength(1);
    },
  );
});
