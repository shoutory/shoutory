import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StorageDriver } from "@shoutory/core/storage";
import type { withAdminClient } from "@shoutory/db/testing";
import { createFsDriver } from "../../src/storage/fs-driver.js";

export type Admin = Parameters<Parameters<typeof withAdminClient>[2]>[0];

export const GENESIS_HEX = "repeat('00', 32)";
export const isoDay = (daysAgo: number, from: Date = new Date()): string =>
  new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate() - daysAgo))
    .toISOString()
    .slice(0, 10);

export interface SigningEnv {
  readonly env: NodeJS.ProcessEnv;
  /** The private key as the environment holds it: base64 of a PKCS#8 DER document. */
  readonly privateKeyText: string;
  readonly seedHex: string;
}

export function signingEnv(keyId = "audit-key-1"): SigningEnv {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const der = privateKey.export({ type: "pkcs8", format: "der" });
  const text = der.toString("base64");
  return {
    privateKeyText: text,
    seedHex: der.subarray(der.length - 32).toString("hex"),
    env: {
      SHOUTORY_AUDIT_SIGNING_KEY: text,
      SHOUTORY_AUDIT_SIGNING_KEY_ID: keyId,
      [`SHOUTORY_AUDIT_PUBLIC_KEY_${keyId}`]: publicKey
        .export({ type: "spki", format: "der" })
        .toString("base64"),
    },
  };
}

/** The public keys only: what a verifier that cannot sign holds. */
export function publicOnly(keys: SigningEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(keys.env).filter(([name]) => name.startsWith("SHOUTORY_AUDIT_PUBLIC_KEY_")),
  );
}

// A folder-backed store that records the keys written under `audit-heads/`, so a test can alter or delete one object.
export interface HeadStore {
  readonly storage: StorageDriver;
  /** The folder the objects live in, for a process that opens the same store. */
  readonly root: string;
  readonly written: string[];
  /** Every key written, whatever its prefix. */
  readonly all: string[];
  read(key: string): Promise<string>;
  drop(): Promise<void>;
}
export async function headStore(): Promise<HeadStore> {
  const root = await mkdtemp(join(tmpdir(), "audit-heads-"));
  const inner = createFsDriver(root);
  const [written, all]: [string[], string[]] = [[], []];
  const storage: StorageDriver = {
    ...inner,
    put: async (key, body, maxBytes, options) => {
      await inner.put(key, body, maxBytes, options);
      all.push(key);
      if (key.startsWith("audit-heads/")) written.push(key);
    },
  };
  const read = async (key: string): Promise<string> => {
    const stream = await inner.get(key);
    return stream ? await new Response(stream).text() : "";
  };
  return { storage, root, written, all, read, drop: () => rm(root, { recursive: true, force: true }) };
}
export const bodyOf = (text: string): ReadableStream<Uint8Array> =>
  new Response(text).body as ReadableStream<Uint8Array>;

// A leaf for a past month, made the way the partition job makes one, so a seeded row has a place to live.
export async function ensureLeaf(a: Admin, day: string): Promise<void> {
  const start = new Date(`${day.slice(0, 7)}-01T00:00:00Z`);
  const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
  const leaf = `audit_logs_${day.slice(0, 4)}_${day.slice(5, 7)}`;
  const exists = await a.query("SELECT to_regclass($1) AS found", [`app.${leaf}`]);
  if (exists.rows[0]?.found) return;
  await a.query(
    `CREATE TABLE app.${leaf} PARTITION OF app.audit_logs FOR VALUES FROM ('${start.toISOString()}') TO ('${end.toISOString()}')`,
  );
  for (const sql of [
    `ALTER TABLE app.${leaf} OWNER TO shoutory_definer`,
    `ALTER TABLE app.${leaf} ENABLE ROW LEVEL SECURITY`,
    `ALTER TABLE app.${leaf} FORCE ROW LEVEL SECURITY`,
    `CREATE TRIGGER audit_logs_no_truncate BEFORE TRUNCATE ON app.${leaf} FOR EACH STATEMENT EXECUTE FUNCTION app.audit_immutable()`,
    `ALTER TABLE app.${leaf} ENABLE ALWAYS TRIGGER audit_logs_immutable`,
  ])
    await a.query(sql);
}

export interface Seeded {
  readonly workspace: string | null;
  readonly organization: string | null;
  readonly ids: string[];
  readonly lastHash: string;
}
interface SeedOptions {
  /** `null` seeds a row of the instance chain. */
  workspace: string | null;
  organization: string | null;
  day: string;
  rows?: number;
  /** Where the first row sits in the day, so a second call adds rows after the first call's. */
  minuteOffset?: number;
  actor?: string;
  action?: string;
  metadata?: Record<string, unknown>;
  ipHmac?: Buffer | null;
}

// One chained row per call with the hash audit_append computes; the head of the day follows the last row.
export async function seedChainDay(a: Admin, o: SeedOptions): Promise<Seeded> {
  await ensureLeaf(a, o.day);
  const ids: string[] = [];
  let lastHash = "";
  for (let n = 0; n < (o.rows ?? 3); n++) {
    const at = `${o.day}T00:${String(n + (o.minuteOffset ?? 0)).padStart(2, "0")}:00Z`;
    const made = await a.query(
      `WITH prev AS (
         SELECT coalesce((SELECT l.hash FROM app.audit_logs l WHERE l.workspace_id IS NOT DISTINCT FROM $1::uuid
           AND l.at >= ($3::date::timestamp AT TIME ZONE 'UTC') AND l.at < (($3::date + 1)::timestamp AT TIME ZONE 'UTC')
           ORDER BY l.at DESC, l.id DESC LIMIT 1), decode(${GENESIS_HEX}, 'hex')) AS p),
       fresh AS (SELECT uuidv7() AS id)
       INSERT INTO app.audit_logs (id, at, workspace_id, organization_id, actor_kind, actor_ref, action, resource_kind,
         resource_id, request_id, ip_hmac, metadata, prev_hash, hash)
       SELECT fresh.id, $4::timestamptz, $1::uuid, $2::uuid, 'user', $5::text, $6::text, 'post', $7::text, 'req-seed',
         $8::bytea, $9::jsonb, prev.p,
         sha256(prev.p || convert_to(jsonb_build_array(fresh.id, $1::uuid, $2::uuid,
           (extract(epoch FROM $4::timestamptz) * 1000000)::bigint, 'user'::text, $5::text, $6::text, 'post'::text,
           $7::text, 'req-seed'::text, encode($8::bytea, 'hex'), $9::jsonb)::text, 'UTF8'))
       FROM prev, fresh RETURNING id, encode(hash, 'hex') AS hash`,
      [
        o.workspace,
        o.organization,
        o.day,
        at,
        o.actor ?? randomUUID(),
        o.action ?? "post.created",
        randomUUID(),
        o.ipHmac ?? null,
        JSON.stringify(o.metadata ?? {}),
      ],
    );
    ids.push(made.rows[0].id);
    lastHash = made.rows[0].hash;
  }
  await a.query(
    `INSERT INTO app.audit_heads (workspace_id, day, head_hash) VALUES ($1, $2::date, decode($3, 'hex'))
     ON CONFLICT ON CONSTRAINT audit_heads_workspace_day_key DO UPDATE SET head_hash = EXCLUDED.head_hash`,
    [o.workspace, o.day, lastHash],
  );
  const broken = await a.query(
    "SELECT id FROM app.audit_chain_check($1::date) WHERE workspace_id IS NOT DISTINCT FROM $2::uuid",
    [o.day, o.workspace],
  );
  if (broken.rows.length > 0)
    throw new Error(`the seeded chain of ${o.day} does not verify at row ${broken.rows[0].id}`);
  return { workspace: o.workspace, organization: o.organization, ids, lastHash };
}

// The superuser lifts the insert-only triggers for one statement, as an operator with the database would.
export async function tamper(a: Admin, run: () => Promise<unknown>): Promise<void> {
  const leaves = (
    await a.query(
      "SELECT inhrelid::regclass::text AS name FROM pg_inherits WHERE inhparent = 'app.audit_logs'::regclass",
    )
  ).rows.map((row) => row.name as string);
  const tables = ["app.audit_logs", ...leaves];
  for (const name of tables) await a.query(`ALTER TABLE ${name} DISABLE TRIGGER USER`);
  try {
    await run();
  } finally {
    for (const name of tables) {
      for (const trigger of ["audit_logs_immutable", "audit_logs_no_truncate"])
        await a.query(`ALTER TABLE ${name} ENABLE ALWAYS TRIGGER ${trigger}`);
    }
  }
}

// A value as a test looks for it: raw, percent-encoded, hex, base64 and JSON-escaped.
export function forms(value: string): string[] {
  const bytes = Buffer.from(value, "utf8");
  return [
    value,
    encodeURIComponent(value),
    bytes.toString("hex"),
    bytes.toString("base64"),
    JSON.stringify(value).slice(1, -1),
  ];
}

// Every row of every table in the application schema, as text: what a dump of the database would hold.
export async function databaseText(a: Admin): Promise<string> {
  const tables = await a.query(
    "SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables WHERE schemaname IN ('app', 'auth')",
  );
  const parts: string[] = [];
  for (const table of tables.rows) {
    const rows = await a.query(`SELECT t::text AS row FROM ${table.name} AS t`);
    for (const row of rows.rows) parts.push(row.row);
  }
  return parts.join("\n");
}
