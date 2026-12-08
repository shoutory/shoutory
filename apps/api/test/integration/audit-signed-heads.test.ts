import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { headMessage, parseAuditKeys } from "@shoutory/core/audit/signing";
import { StorageError } from "@shoutory/core/storage";
import { type TenantCtx, withTenant } from "@shoutory/db/context";
import { cloneTemplate, readTestEnv, type TestDatabase, withAdminClient } from "@shoutory/db/testing";
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from "vitest";
import { judgeDays, readDayFacts } from "../../src/audit/verify.js";
import { closeAuditHeads } from "../../src/jobs/audit-head-close.js";
import { createLogger, type Logger } from "../../src/logging/logger.js";
import {
  type Admin,
  bodyOf,
  databaseText,
  forms,
  type HeadStore,
  headStore,
  isoDay,
  publicOnly,
  type Seeded,
  type SigningEnv,
  seedChainDay,
  signingEnv,
  tamper,
} from "../support/audit-seed.js";

const env = readTestEnv();
const DAY = isoDay(3);
const NOW = new Date();

let db: TestDatabase;
let stores: HeadStore[] = [];
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
});
afterAll(() => db.drop());
afterEach(async () => {
  await Promise.all(stores.map((store) => store.drop()));
  stores = [];
});

const admin = <T>(run: (client: Admin) => Promise<T>) => withAdminClient(env, db.name, run);

interface World {
  readonly ws: string;
  readonly org: string;
  readonly ctx: TenantCtx;
}
async function world(): Promise<World> {
  const [org, ws, user] = [randomUUID(), randomUUID(), randomUUID()];
  await admin(async (a) => {
    await a.query(`INSERT INTO auth."user" (id, name, email) VALUES ($1, 'heads-user', $2)`, [
      user,
      `${user}@example.test`,
    ]);
    await a.query("INSERT INTO app.organizations (id, name, slug, type) VALUES ($1, $2, $2, 'team')", [
      org,
      `o-${org}`,
    ]);
    await a.query("INSERT INTO app.workspaces (id, organization_id, name, slug) VALUES ($1, $2, $3, $3)", [
      ws,
      org,
      `w-${ws}`,
    ]);
    await a.query(
      `INSERT INTO app.workspace_members (workspace_id, user_id, role_id, status)
       SELECT $1, $2, id, 'active' FROM app.roles WHERE workspace_id IS NULL AND key = 'owner'`,
      [ws, user],
    );
  });
  const ctx: TenantCtx = {
    organizationId: org,
    workspaceIds: [ws],
    writeWorkspaceId: ws,
    principalKind: "user",
    principalId: user,
  };
  return { ws, org, ctx };
}

async function newStore(): Promise<HeadStore> {
  const store = await headStore();
  stores.push(store);
  return store;
}
const closeWith = (
  store: HeadStore,
  keys: NodeJS.ProcessEnv | undefined,
  now = NOW,
  logger?: Logger,
  batch?: number,
) =>
  closeAuditHeads({
    pool: db.pool("worker"),
    storage: store.storage,
    env: keys ?? {},
    now,
    ...(logger ? { logger } : {}),
    ...(batch === undefined ? {} : { batch }),
  });
async function verifyWith(w: World, store: HeadStore, keys: NodeJS.ProcessEnv, from = DAY, to = DAY) {
  const facts = await withTenant(db.pool("app"), w.ctx, (tx) => readDayFacts(tx, w.ws, from, to, NOW));
  return judgeDays(
    { workspaceId: w.ws, storage: store.storage, keys: parseAuditKeys(keys), now: NOW },
    facts,
  );
}
const headRow = (ws: string) =>
  admin(
    async (a) =>
      (
        await a.query(
          "SELECT encode(signature, 'hex') AS signature, alg, key_id, encode(head_hash, 'hex') AS head FROM app.audit_heads WHERE workspace_id = $1 AND day = $2::date",
          [ws, DAY],
        )
      ).rows,
  );

async function signedDay(
  keys: SigningEnv,
  rows = 3,
): Promise<{ w: World; seeded: Seeded; store: HeadStore }> {
  const w = await world();
  const seeded = await admin((a) =>
    seedChainDay(a, { workspace: w.ws, organization: w.org, day: DAY, rows }),
  );
  const store = await newStore();
  await closeWith(store, keys.env);
  return { w, seeded, store };
}

interface Row {
  readonly title: string;
  readonly states: readonly string[];
  readonly first?: (ids: string[]) => string;
  /** The next close completes the head from its object: the row ends as it was before the change. */
  readonly restored?: boolean;
  readonly change: (a: Admin, ctx: { w: World; ids: string[]; store: HeadStore }) => Promise<unknown>;
}
const UPDATE_HEAD = (sql: string) => (a: Admin, c: { w: World }) =>
  a.query(`UPDATE app.audit_heads SET ${sql} WHERE workspace_id = $1 AND day = $2::date`, [c.w.ws, DAY]);
const DELETE_ROWS = (a: Admin, c: { w: World }, only?: string) =>
  a.query(
    `DELETE FROM app.audit_logs WHERE workspace_id = $1 ${only ? "AND id = $2" : ""}`,
    only ? [c.w.ws, only] : [c.w.ws],
  );

const MATRIX: readonly Row[] = [
  {
    title: "an edited row",
    states: ["broken"],
    change: (a, c) =>
      a.query(`UPDATE app.audit_logs SET metadata = '{"edited":true}' WHERE id = $1`, [c.ids[1]]),
  },
  {
    title: "a deleted middle row",
    states: ["broken"],
    first: (ids) => ids[2] as string,
    change: (a, c) => DELETE_ROWS(a, c, c.ids[1]),
  },
  {
    title: "a deleted last row",
    states: ["broken"],
    first: (ids) => ids[1] as string,
    change: (a, c) => DELETE_ROWS(a, c, c.ids[2]),
  },
  {
    title: "a deleted day with rows and head gone",
    states: ["head_missing"],
    change: async (a, c) => {
      await DELETE_ROWS(a, c);
      await a.query("DELETE FROM app.audit_heads WHERE workspace_id = $1 AND day = $2::date", [c.w.ws, DAY]);
    },
  },
  {
    title: "a forged head",
    states: ["broken"],
    change: UPDATE_HEAD("head_hash = sha256('forged'::bytea)"),
  },
  {
    title: "a forged signature",
    states: ["signature_invalid"],
    change: UPDATE_HEAD("signature = decode(repeat('ab', 64), 'hex')"),
  },
  {
    title: "a valid signature by another key under a known key_id",
    states: ["signature_invalid"],
    change: async (a, c) => {
      const head = await a.query(
        "SELECT encode(head_hash, 'hex') AS hex FROM app.audit_heads WHERE workspace_id = $1 AND day = $2::date",
        [c.w.ws, DAY],
      );
      const message = headMessage({
        chain: c.w.ws,
        day: DAY,
        headHashHex: head.rows[0].hex,
        keyId: "audit-key-1",
      });
      const forged = sign(null, message, generateKeyPairSync("ed25519").privateKey);
      await a.query("UPDATE app.audit_heads SET signature = $3 WHERE workspace_id = $1 AND day = $2::date", [
        c.w.ws,
        DAY,
        forged,
      ]);
    },
  },
  {
    // The object still holds the signed head and its signature, so the close job completes the row from it.
    title: "a signature set to null (a crash before the signature was stored)",
    states: ["signature_missing"],
    restored: true,
    change: UPDATE_HEAD("signature = NULL"),
  },
  {
    title: "a signature set to null on a head that also moved",
    states: ["broken"],
    change: UPDATE_HEAD("signature = NULL, head_hash = sha256('forged'::bytea)"),
  },
  { title: "an unknown key_id", states: ["key_unknown"], change: UPDATE_HEAD("key_id = 'ghost-key'") },
  {
    title: "a head object that is missing",
    states: ["object_missing"],
    change: (_a, c) => c.store.storage.delete(c.store.written[0] as string),
  },
  {
    title: "a head object that was altered",
    states: ["object_mismatch"],
    change: async (_a, c) => {
      const key = c.store.written[0] as string;
      await c.store.storage.delete(key);
      await c.store.storage.put(key, bodyOf('{"head":"altered"}'), 1_000);
    },
  },
  {
    title: "a rewritten chain with recomputed hashes and a moved head",
    states: ["signature_invalid", "object_mismatch"],
    change: async (a, c) => {
      await DELETE_ROWS(a, c);
      await seedChainDay(a, {
        workspace: c.w.ws,
        organization: c.w.org,
        day: DAY,
        rows: 3,
        metadata: { rewritten: true },
      });
    },
  },
  {
    title: "a row that lands in an already signed day",
    states: ["signature_invalid", "object_mismatch"],
    change: (a, c) =>
      seedChainDay(a, {
        workspace: c.w.ws,
        organization: c.w.org,
        day: DAY,
        rows: 1,
        minuteOffset: 30,
        metadata: { late: true },
      }),
  },
];

describe("the tamper matrix: a signed day is checked against its signature and the object outside the database", () => {
  const keys = signingEnv();
  it.each(MATRIX)("$title is reported and never re-signed", async (row) => {
    const { w, seeded, store } = await signedDay(keys);
    expect(await verifyWith(w, store, publicOnly(keys))).toEqual([{ day: DAY, state: "verified" }]);
    const signedHead = await headRow(w.ws);
    await admin((a) => tamper(a, () => row.change(a, { w, ids: seeded.ids, store })));
    const changedHead = await headRow(w.ws);

    const answer = await verifyWith(w, store, publicOnly(keys));
    expect(answer).toHaveLength(1);
    expect(row.states).toContain(answer[0]?.state);
    if (row.first) expect(answer[0]?.firstBrokenId).toBe(row.first(seeded.ids));

    await closeWith(store, keys.env);
    expect(await headRow(w.ws)).toEqual(row.restored ? signedHead : changedHead);
  });

  it("a legitimately purged day is refused as outside the cut-off, never reported as a break", async () => {
    const w = await world();
    const old = isoDay(1_000);
    await admin((a) => seedChainDay(a, { workspace: w.ws, organization: w.org, day: old, rows: 2 }));
    const store = await newStore();
    await admin((a) => a.query("SELECT removed FROM app.purge_expired('audit_logs')"));
    const refused = verifyWith(w, store, publicOnly(keys), old, old);
    await expect(refused).rejects.toMatchObject({ code: "outside_retention" });
    expect(await verifyWith(w, store, publicOnly(keys), isoDay(1), isoDay(1))).toHaveLength(1);
  });
});

describe("what verify answers", () => {
  const keys = signingEnv();

  it("names the first broken row of a day with two", async () => {
    const { w, seeded, store } = await signedDay(keys, 4);
    await admin((a) =>
      tamper(a, () =>
        a.query(`UPDATE app.audit_logs SET metadata = '{"edited":true}' WHERE id = ANY ($1::uuid[])`, [
          [seeded.ids[1], seeded.ids[3]],
        ]),
      ),
    );
    expect(await verifyWith(w, store, publicOnly(keys))).toEqual([
      { day: DAY, state: "broken", firstBrokenId: seeded.ids[1] },
    ]);
  });

  it("a signed head with no rows reports the rows as missing", async () => {
    const { w, store } = await signedDay(keys);
    await admin((a) => tamper(a, () => DELETE_ROWS(a, { w })));
    expect(await verifyWith(w, store, publicOnly(keys))).toEqual([{ day: DAY, state: "rows_missing" }]);
  });
});

describe("closing days that cannot be signed", () => {
  const keys = signingEnv();

  const editRow = (id: string | undefined) => () =>
    admin((a) =>
      tamper(a, () => a.query(`UPDATE app.audit_logs SET metadata = '{"edited":true}' WHERE id = $1`, [id])),
    );

  it("does not sign a day whose chain is broken, and verify names the first broken row", async () => {
    const w = await world();
    const seeded = await admin((a) => seedChainDay(a, { workspace: w.ws, organization: w.org, day: DAY }));
    await editRow(seeded.ids[1])();
    const store = await newStore();
    await closeWith(store, keys.env);
    expect(await headRow(w.ws)).toEqual([expect.objectContaining({ signature: null })]);
    expect(store.written).toEqual([]);
    expect(await verifyWith(w, store, publicOnly(keys))).toEqual([
      { day: DAY, state: "broken", firstBrokenId: seeded.ids[1] },
    ]);
  });

  it("goes on to newer days when older heads cannot be signed, however small the batch", async () => {
    const w = await world();
    const [stuckA, stuckB, healthy] = [isoDay(6), isoDay(5), isoDay(4)];
    for (const day of [stuckA, stuckB]) {
      const seeded = await admin((a) =>
        seedChainDay(a, { workspace: w.ws, organization: w.org, day, rows: 2 }),
      );
      await editRow(seeded.ids[0])();
    }
    await admin((a) => seedChainDay(a, { workspace: w.ws, organization: w.org, day: healthy, rows: 2 }));
    const store = await newStore();
    await closeWith(store, keys.env, NOW, undefined, 2);
    const signed = await admin((a) =>
      a.query("SELECT day::text FROM app.audit_heads WHERE workspace_id = $1 AND signature IS NOT NULL", [
        w.ws,
      ]),
    );
    expect(signed.rows.map((row) => row.day)).toEqual([healthy]);
  });
});

describe("closing days when the store refuses one of them", () => {
  it("signs the other days, then fails the job so the operator sees it", async () => {
    const keys = signingEnv();
    const w = await world();
    const [refused, ...others] = [isoDay(6), isoDay(5), isoDay(4)];
    for (const day of [refused, ...others])
      await admin((a) => seedChainDay(a, { workspace: w.ws, organization: w.org, day, rows: 2 }));
    const store = await newStore();
    const refusing: HeadStore = {
      ...store,
      storage: {
        ...store.storage,
        put: (key, ...rest) =>
          key.includes(refused)
            ? Promise.reject(new StorageError("failed"))
            : store.storage.put(key, ...rest),
      },
    };
    await expect(closeWith(refusing, keys.env)).rejects.toBeInstanceOf(StorageError);
    const signed = await admin((a) =>
      a.query(
        "SELECT day::text FROM app.audit_heads WHERE workspace_id = $1 AND signature IS NOT NULL ORDER BY day",
        [w.ws],
      ),
    );
    expect(signed.rows.map((row) => row.day)).toEqual(others);
  });
});

describe("when a day is closed", () => {
  const keys = signingEnv();

  it("with no key at the close the day stays unsigned and no signature or object is written", async () => {
    const w = await world();
    await admin((a) => seedChainDay(a, { workspace: w.ws, organization: w.org, day: DAY }));
    const store = await newStore();
    await closeWith(store, undefined);
    expect(await headRow(w.ws)).toEqual([expect.objectContaining({ signature: null, key_id: null })]);
    expect(store.written).toEqual([]);
    expect(await verifyWith(w, store, {})).toEqual([{ day: DAY, state: "unsigned" }]);
  });

  it("today and yesterday are open, a signed day is verified, and the clock is the one passed in", async () => {
    const w = await world();
    for (const day of [isoDay(0), isoDay(1), isoDay(2), isoDay(3)]) {
      await admin((a) => seedChainDay(a, { workspace: w.ws, organization: w.org, day }));
    }
    const store = await newStore();
    await closeWith(store, keys.env);
    const answers = await verifyWith(w, store, publicOnly(keys), isoDay(3), isoDay(0));
    expect(answers.map((a) => [a.day, a.state])).toEqual([
      [isoDay(3), "verified"],
      [isoDay(2), "verified"],
      [isoDay(1), "open"],
      [isoDay(0), "open"],
    ]);
  });

  it("the instance chain is closed and signed like a workspace chain", async () => {
    await admin((a) =>
      seedChainDay(a, { workspace: null, organization: null, day: DAY, actor: randomUUID() }),
    );
    const store = await newStore();
    await closeWith(store, keys.env);
    const found = await admin((a) =>
      a.query("SELECT key_id FROM app.audit_heads WHERE workspace_id IS NULL AND day = $1::date", [DAY]),
    );
    expect(found.rows).toEqual([{ key_id: "audit-key-1" }]);
  });
});

describe("the signing key stays out of the database, the logs, the errors and the answers", () => {
  it("is absent in raw, percent, hex, base64 and JSON-escaped forms from every table, log line, object and answer", async () => {
    const keys = signingEnv("audit-key-canary");
    const lines: string[] = [];
    const logger = createLogger({ secrets: [], stream: { write: (line) => void lines.push(line) } });
    const w = await world();
    await admin((a) => seedChainDay(a, { workspace: w.ws, organization: w.org, day: DAY }));
    const store = await newStore();
    await closeWith(store, keys.env, NOW, logger);
    const answer = await verifyWith(w, store, publicOnly(keys));
    const seedText = Buffer.from(keys.seedHex, "hex").toString("base64");
    const everything = [
      await admin(databaseText),
      lines.join("\n"),
      JSON.stringify(answer),
      await store.read(store.written[0] as string),
    ].join("\n");
    expect(store.written).toHaveLength(1);
    for (const form of [...forms(keys.privateKeyText), ...forms(seedText), keys.seedHex]) {
      expect(everything).not.toContain(form);
    }
  });
});
