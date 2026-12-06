import { randomUUID } from "node:crypto";
import { cloneTemplate, readTestEnv, type TestDatabase, withAdminClient } from "@shoutory/db/testing";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { run } from "../../src/cli/main.js";
import { closeAuditHeads } from "../../src/jobs/audit-head-close.js";
import { headStore, isoDay, publicOnly, seedChainDay, signingEnv, tamper } from "../support/audit-seed.js";

const env = readTestEnv();

let db: TestDatabase;
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
});
afterAll(() => db.drop());

const today = () => new Date().toISOString().slice(0, 10);
const verify = async (...args: string[]) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(
    ["audit", "verify", ...args],
    { SHOUTORY_DATABASE_URL_OWNER: db.url("owner") },
    {
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    },
  );
  return { code, out, err };
};

describe("shoutory audit verify", () => {
  it("exits 0 for an empty day and for a day whose chain holds", async () => {
    expect(await verify()).toMatchObject({ code: 0, out: [`audit chain verified for ${today()}`] });
    for (const n of [1, 2]) {
      await db
        .pool("auth")
        .query("SELECT app.audit_insert_instance('auth.sign_in', 'user', $1, 'req-1', NULL, '{}')", [
          `cli-${n}`,
        ]);
    }
    expect(await verify(today())).toMatchObject({ code: 0, out: [`audit chain verified for ${today()}`] });
  });

  it("exits 1 and names the row when a row of the day was edited", async () => {
    const written = await withAdminClient(env, db.name, async (a) => {
      const rows = (
        await a.query("SELECT id, tableoid::regclass::text AS leaf FROM app.audit_logs ORDER BY at, id")
      ).rows as { id: string; leaf: string }[];
      await a.query(`ALTER TABLE ${rows[0]?.leaf} DISABLE TRIGGER audit_logs_immutable`);
      await a.query(`UPDATE app.audit_logs SET metadata = '{"edited":1}' WHERE id = $1`, [rows[0]?.id]);
      await a.query(`ALTER TABLE ${rows[0]?.leaf} ENABLE ALWAYS TRIGGER audit_logs_immutable`);
      return rows[0]?.id;
    });
    const result = await verify();
    expect(result.code).toBe(1);
    expect(result.out).toEqual([]);
    expect(result.err).toEqual([`audit chain broken on ${today()} at row ${written} (instance chain)`]);
  });
});

describe("shoutory audit verify of signed days", () => {
  it("checks a signed head against its signature and its object, and exits 1 naming the chain that does not hold", async () => {
    const keys = signingEnv();
    const store = await headStore();
    const [org, ws] = [randomUUID(), randomUUID()];
    const day = isoDay(3);
    await withAdminClient(env, db.name, async (a) => {
      await a.query("INSERT INTO app.organizations (id, name, slug, type) VALUES ($1, $2, $2, 'team')", [
        org,
        `o-${org}`,
      ]);
      await a.query("INSERT INTO app.workspaces (id, organization_id, name, slug) VALUES ($1, $2, $3, $3)", [
        ws,
        org,
        `w-${ws}`,
      ]);
      await seedChainDay(a, { workspace: ws, organization: org, day, rows: 2 });
    });
    await closeAuditHeads({
      pool: db.pool("worker"),
      storage: store.storage,
      env: keys.env,
      now: new Date(),
    });
    const settings = { ...publicOnly(keys), SHOUTORY_STORAGE_DRIVER: "fs", SHOUTORY_DATA_DIR: store.root };
    const check = async () => {
      const [out, err]: [string[], string[]] = [[], []];
      const code = await run(
        ["audit", "verify", day],
        { SHOUTORY_DATABASE_URL_OWNER: db.url("owner"), ...settings },
        { stdout: (line) => out.push(line), stderr: (line) => err.push(line) },
      );
      return { code, out, err };
    };
    expect(await check()).toMatchObject({ code: 0, out: [`audit chain verified for ${day}`] });

    const key = store.written[0] as string;
    await store.storage.delete(key);
    expect(await check()).toMatchObject({
      code: 1,
      out: [],
      err: [`audit head of ${ws} on ${day}: object_missing`],
    });
    await store.drop();
  });
});

const keys = signingEnv();
const setup = async (daysAgo: number, close: boolean) => {
  const store = await headStore();
  const [org, ws] = [randomUUID(), randomUUID()];
  const day = isoDay(daysAgo);
  await withAdminClient(env, db.name, async (a) => {
    await a.query("INSERT INTO app.organizations (id, name, slug, type) VALUES ($1, $2, $2, 'team')", [
      org,
      `o-${org}`,
    ]);
    await a.query("INSERT INTO app.workspaces (id, organization_id, name, slug) VALUES ($1, $2, $3, $3)", [
      ws,
      org,
      `w-${ws}`,
    ]);
    await seedChainDay(a, { workspace: ws, organization: org, day, rows: 2 });
  });
  if (close) {
    await closeAuditHeads({
      pool: db.pool("worker"),
      storage: store.storage,
      env: keys.env,
      now: new Date(),
    });
  }
  const check = async (settings: NodeJS.ProcessEnv = {}) => {
    const [out, err]: [string[], string[]] = [[], []];
    const code = await run(
      ["audit", "verify", day],
      {
        SHOUTORY_DATABASE_URL_OWNER: db.url("owner"),
        SHOUTORY_STORAGE_DRIVER: "fs",
        SHOUTORY_DATA_DIR: store.root,
        ...settings,
      },
      { stdout: (line) => out.push(line), stderr: (line) => err.push(line) },
    );
    return { code, out, err };
  };
  return { ws, day, store, check };
};

describe("shoutory audit verify of days without a usable signature", () => {
  it("reads the object when the signature is null, so a head the object still holds is signature_missing", async () => {
    const { ws, day, store, check } = await setup(4, true);
    await withAdminClient(env, db.name, (a) =>
      a.query("UPDATE app.audit_heads SET signature = NULL WHERE workspace_id = $1 AND day = $2::date", [
        ws,
        day,
      ]),
    );
    expect(await check()).toMatchObject({
      code: 1,
      out: [],
      err: [`audit head of ${ws} on ${day}: signature_missing`],
    });
    await store.drop();
  });

  it("prints unsigned, never verified, for a closed day nobody signed", async () => {
    const { ws, day, store, check } = await setup(5, false);
    const answer = await check();
    expect(answer.code).toBe(0);
    expect(answer.out).toEqual([`audit chain intact for ${day}; unsigned heads: ${ws}`]);
    await store.drop();
  });

  it("reports a chain-day that only the head objects remember: rows and head gone", async () => {
    const { ws, day, store, check } = await setup(6, true);
    await withAdminClient(env, db.name, (a) =>
      tamper(a, async () => {
        await a.query("DELETE FROM app.audit_logs WHERE workspace_id = $1", [ws]);
        await a.query("DELETE FROM app.audit_heads WHERE workspace_id = $1 AND day = $2::date", [ws, day]);
      }),
    );
    expect(await check(publicOnly(keys))).toMatchObject({
      code: 1,
      out: [],
      err: [`audit head of ${ws} on ${day}: head_missing`],
    });
    await store.drop();
  });
});

describe("shoutory audit verify arguments", () => {
  it.each([[["2026-13-40"]], [["yesterday"]], [["2026-11-19", "extra"]]])(
    "a bad day argument %j is a usage error",
    async (args) => {
      expect(await verify(...args)).toMatchObject({ code: 2, out: [] });
    },
  );
});
