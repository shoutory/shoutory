import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { afterAll, describe, expect, inject, it } from "vitest";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";

const ROWS = 5000;
const env = readTestEnv();
const db: TestDatabase = await cloneTemplate(env, inject("shoutoryTemplate"));
afterAll(() => db.drop());
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);

interface WindowClass {
  class: string;
  table_name: string;
}
// Read from the table, so that a class added without an index for its scan fails here.
const CLASSES = await admin(
  async (a) =>
    (
      await a.query<WindowClass>(
        "SELECT class, table_name FROM app.retention_classes WHERE kind = 'window' ORDER BY class",
      )
    ).rows,
);

interface Column {
  name: string;
  type: string;
  full: string;
  is_enum: boolean;
  needed: boolean;
}
const COLUMNS = `SELECT a.attname AS name, t.typname AS type, format_type(a.atttypid, NULL) AS full,
    t.typtype = 'e' AS is_enum, a.attnotnull AND NOT a.atthasdef AS needed
  FROM pg_attribute AS a JOIN pg_type AS t ON t.oid = a.atttypid
  WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped
    AND a.attgenerated = '' AND a.attidentity = ''`;

// A value of each type; every time is a day ahead, so that no row has expired.
const VALUE: Record<string, string> = {
  uuid: "gen_random_uuid()",
  text: "'seed-' || g",
  timestamptz: "now() + interval '1 day'",
  date: "current_date + 1",
  bytea: "uuid_send(gen_random_uuid())",
  int2: "g",
  int4: "g",
  int8: "g",
  numeric: "g",
  float8: "g",
  bool: "false",
  jsonb: "'{}'",
  interval: "interval '1 hour'",
  inet: "'127.0.0.1'",
  _text: "'{}'",
  _uuid: "'{}'",
  _int4: "'{}'",
  pg_snapshot: "pg_current_snapshot()",
  xid8: "pg_current_xact_id()",
};
// The rows a class keeps are the ones its partial index holds, so the seed is made of those.
const KEPT: Record<string, Record<string, string>> = {
  "app.email_outbox": { state: "'sent'" },
  "app.post_versions": { kind: "'autosave'" },
  "auth.oauth_client": { registration_kind: "'dcr'" },
};
const isTime = (column: Column) => column.type === "timestamptz" || column.type === "date";

async function seed(a: Client, table: string): Promise<void> {
  // The generated values meet no rule of the table; only the shape of its indexes and statistics is under test.
  const checks = await a.query<{ name: string }>(
    "SELECT quote_ident(conname) AS name FROM pg_constraint WHERE conrelid = $1::regclass AND contype = 'c'",
    [table],
  );
  for (const { name } of checks.rows) await a.query(`ALTER TABLE ${table} DROP CONSTRAINT ${name}`);
  const kept = KEPT[table] ?? {};
  const columns = (await a.query<Column>(COLUMNS, [table])).rows.filter(
    (column) => column.needed || isTime(column) || column.name in kept,
  );
  const values = columns.map(
    (column) =>
      kept[column.name] ?? (column.is_enum ? `(enum_range(NULL::${column.full}))[1]` : VALUE[column.type]),
  );
  const unknown = columns.filter((_, at) => values[at] === undefined).map((column) => column.type);
  if (unknown.length > 0) throw new Error(`${table}: no seed value for ${unknown.join(", ")}`);
  const names = columns.map((column) => `"${column.name}"`).join(", ");
  await a.query(
    `INSERT INTO ${table} (${names}) SELECT ${values.join(", ")} FROM generate_series(1, ${ROWS}) AS g`,
  );
  await a.query(`ANALYZE ${table}`);
}

await admin(async (a) => {
  await a.query("SET session_replication_role = replica");
  for (const table of new Set(CLASSES.map((row) => row.table_name))) await seed(a, table);
});

interface PlanNode {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Index Cond"?: string;
  Plans?: PlanNode[];
}
const nodes = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodes)];

const WATCH = `LOAD 'auto_explain';
  SET auto_explain.log_min_duration = 0;
  SET auto_explain.log_nested_statements = on;
  SET auto_explain.log_format = json;
  SET auto_explain.log_level = notice;
  SET client_min_messages = notice;
  SET statement_timeout = '30s'`;

// The plan PostgreSQL ran for the delete inside `purge_expired`, and the number of rows that delete removed.
async function run(klass: string): Promise<{ removed: number; plan: PlanNode[] }> {
  return admin(async (a) => {
    const notices: string[] = [];
    a.on("notice", (notice) => notices.push(notice.message ?? ""));
    await a.query(WATCH);
    const answer = await a.query("SELECT removed FROM app.purge_expired($1)", [klass]);
    const logged = notices
      .filter((message) => message.includes("plan:"))
      .map((message) => JSON.parse(message.slice(message.indexOf("{"))))
      .find((entry) => (entry["Query Text"] as string).startsWith("DELETE FROM "));
    return { removed: Number(answer.rows[0]?.removed), plan: nodes(logged.Plan) };
  });
}

const INDEXED = ["Index Scan", "Index Only Scan", "Bitmap Heap Scan"];

// The classes whose table the removal reads whole, each with why no index may hold its time.
const READ_WHOLE = [
  {
    class: "app.rate_buckets",
    why: "every take rewrites the time, so an index would end its heap-only updates",
  },
];

// The columns by which an operation names another, and whether an index leads each, the workspace aside.
const SELF_KEYS = `
  SELECT a.attname AS name, EXISTS (SELECT 1 FROM pg_index AS i WHERE i.indrelid = f.conrelid
      AND a.attnum = CASE WHEN i.indkey[0] = w.attnum THEN i.indkey[1] ELSE i.indkey[0] END) AS indexed
  FROM pg_constraint AS f
  JOIN pg_attribute AS w ON w.attrelid = f.conrelid AND w.attname = 'workspace_id'
  JOIN pg_attribute AS a ON a.attrelid = f.conrelid AND a.attnum = ANY (f.conkey) AND a.attnum <> w.attnum
  WHERE f.contype = 'f' AND f.conrelid = 'app.operations'::regclass AND f.confrelid = f.conrelid
  ORDER BY a.attname`;

describe("what a removal relies on in the schema", () => {
  // Without one, each removed operation reads the whole table for the rows that name it.
  it("leads an index with each column by which an operation names another", async () => {
    const keys = await admin(async (a) => (await a.query(SELF_KEYS)).rows);
    expect(keys).toEqual(
      ["depends_on_operation_id", "superseded_by_operation_id", "supersedes_operation_id"].map((name) => ({
        name,
        indexed: true,
      })),
    );
  });

  it("holds no client without the time it was made, which its age is counted from", async () => {
    const found = await admin(
      async (a) =>
        (
          await a.query(
            `SELECT is_nullable FROM information_schema.columns
             WHERE table_schema = 'auth' AND table_name = 'oauth_client' AND column_name = 'created_at'`,
          )
        ).rows,
    );
    expect(found).toEqual([{ is_nullable: "NO" }]);
  });
});

describe("the nightly removal", () => {
  // The batch is the part under the limit: the scan that has to find nothing without reading every row.
  it.each(CLASSES.filter((one) => READ_WHOLE.every((whole) => whole.class !== one.class)))(
    "$class finds its rows through an index on a table where none has expired",
    async ({ class: klass, table_name: table }) => {
      const { removed, plan } = await run(klass);
      expect(removed).toBe(0);
      // Nor may the delete around the batch read the table through, to compare each row with an empty batch.
      const whole = plan.filter(
        (node) => node["Node Type"] === "Seq Scan" && node["Relation Name"] === table.split(".")[1],
      );
      expect(whole).toEqual([]);
      const limit = plan.find((node) => node["Node Type"] === "Limit") as PlanNode;
      const scan = nodes(limit).find((node) => node["Relation Name"] === table.split(".")[1]) as PlanNode;
      expect(INDEXED).toContain(scan["Node Type"]);
      const condition = nodes(scan).find((node) => node["Index Cond"] !== undefined)?.["Index Cond"];
      expect(condition).toMatch(/<=? \(?'/);
    },
    40_000,
  );

  it.each(READ_WHOLE)(
    "$class is read once, in one scan: $why",
    async ({ class: klass }) => {
      const { removed, plan } = await run(klass);
      expect(removed).toBe(0);
      const table = klass.split(".")[1];
      const reads = plan.filter((node) => node["Relation Name"] === table).map((node) => node["Node Type"]);
      expect(reads.filter((type) => type === "Seq Scan")).toHaveLength(1);
      expect(reads.filter((type) => INDEXED.includes(type))).toEqual([]);
    },
    40_000,
  );

  it("removes the attempts of an operation settled over a year ago and keeps those of an open one", async () => {
    const [old, open] = [randomUUID(), randomUUID()];
    const ws = randomUUID();
    await admin(async (a) => {
      await a.query("SET session_replication_role = replica");
      await a.query(
        `INSERT INTO app.operations (id, workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
           fencing_token, last_actor, due_at, lateness_deadline, idempotency_marker, requested_by, settled_at)
         SELECT x.id, $1, gen_random_uuid(), gen_random_uuid(), 'fixture', 'publish.fixture', 'publish', x.state,
           x.effect, 1, 'S', now(), now(), 'attempt-' || x.id, gen_random_uuid(), x.settled
         FROM (VALUES ($2::uuid, 'published', 'confirmed', now() - interval '13 months'),
           ($3::uuid, 'pending', 'none', NULL)) AS x (id, state, effect, settled)`,
        [ws, old, open],
      );
      await a.query(
        `INSERT INTO app.operation_attempts (workspace_id, operation_id, attempt_no, step, fencing_token, effect,
           started_at)
         SELECT $1, x.id, 1, 'commit', 1, 'none', now() - interval '2 years'
         FROM (VALUES ($2::uuid), ($3::uuid)) AS x (id)`,
        [ws, old, open],
      );
    });
    await db.pool("worker").query("SELECT * FROM app.purge_expired('app.operation_attempts')");
    const left = await admin(
      async (a) =>
        (await a.query("SELECT operation_id FROM app.operation_attempts WHERE workspace_id = $1", [ws])).rows,
    );
    expect(left).toEqual([{ operation_id: open }]);
  });
});
