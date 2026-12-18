#!/usr/bin/env node
// Builds one database from the migration files of a git ref and one from this checkout, plants the same rows in both,
// and records for every purpose, table and command what the definer role does under that purpose: how many rows a
// read, an update or a delete reaches, and how an insert or a changing update ends. It prints every probe whose
// answer differs between the two databases.
//
//   node scripts/definer-behaviour-diff.mjs <ref>
//
// Needs the same running PostgreSQL and the same variables as catalog-diff.mjs, and `pnpm exec tsc -b` first.
// Exit codes: 0 no difference, 1 a difference, 2 a usage or build error.
//
// A table that cannot take a generic row (its constraints refuse one) is listed as unseeded: a read of it finds no row on
// either side, so only its writes and the policy comparison of catalog-diff.mjs --policies speak for it.
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { definerGrants, diffSnapshots, withRefDatabases } from "./catalog-diff.mjs";

const { Client } = createRequire(new URL("../packages/db/package.json", import.meta.url))("pg");

const COMMANDS = ["select", "insert", "update", "delete"];
const NONE = "(none)";
const EMPTY = "(empty)";
const SHOWN = 25;

// A table name is bare for the app schema and `schema.table` for any other.
const rel = (table) => (table.includes(".") ? table : `app.${table}`);

// The same people, organizations and workspaces on both sides, under fixed ids.
const TENANCY_SEED = `
  INSERT INTO auth."user" (id, name, email, email_verified) VALUES
    ('00000000-0000-7000-8000-0000000000a1', 'probe-owner', 'probe-owner@example.test', true);
  INSERT INTO app.organizations (id, name, slug, type) VALUES
    ('00000000-0000-7000-8000-0000000000b1', 'probe-org', 'probe-org', 'team');
  INSERT INTO app.organization_members (organization_id, user_id, org_role) VALUES
    ('00000000-0000-7000-8000-0000000000b1', '00000000-0000-7000-8000-0000000000a1', 'owner');
  INSERT INTO app.workspaces (id, organization_id, name, slug) VALUES
    ('00000000-0000-7000-8000-0000000000c1', '00000000-0000-7000-8000-0000000000b1', 'probe-ws', 'probe-ws');
  INSERT INTO app.workspace_members (workspace_id, user_id, role_id) VALUES
    ('00000000-0000-7000-8000-0000000000c1', '00000000-0000-7000-8000-0000000000a1',
     (SELECT r.id FROM app.roles r WHERE r.workspace_id IS NULL AND r.key = 'owner'));`;

const FILL = [
  [/\[\]$/, "'{}'"],
  [/^uuid$/, "'00000000-0000-7000-8000-0000000000ee'"],
  [/^(text|character varying|character|name|citext)/, "'probe'"],
  [/^(smallint|integer|bigint|numeric|real|double precision)/, "1"],
  [/^boolean$/, "false"],
  [/^timestamp/, "now()"],
  [/^date$/, "current_date"],
  [/^time/, "'00:00:00'"],
  [/^jsonb?$/, "'{}'"],
  [/^pg_snapshot$/, "'1:1:'"],
  [/^bytea$/, "'\\x00'"],
];

async function insertRow(client, sql) {
  await client.query("SAVEPOINT seed");
  try {
    await client.query(sql);
    await client.query("RELEASE SAVEPOINT seed");
    return null;
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT seed");
    return error.message.slice(0, 80);
  }
}

// A check constraint that refuses the generic row is dropped from the probe database, on both sides alike: the probes
// judge row security, which the constraint does not change.
async function dropChecks(client, table) {
  const found = await client.query(
    "SELECT conname FROM pg_constraint WHERE conrelid = $1::regclass AND contype = 'c' AND conislocal",
    [rel(table)],
  );
  for (const { conname } of found.rows) {
    await client.query(`ALTER TABLE ${rel(table)} DROP CONSTRAINT "${conname}"`);
  }
}

async function seedTable(client, table) {
  const present = await client.query(`SELECT 1 FROM ${rel(table)} LIMIT 1`);
  if (present.rowCount > 0) return null;
  const columns = (
    await client.query(
      `SELECT a.attname, format_type(a.atttypid, a.atttypmod) AS type FROM pg_attribute a
       WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped
         AND a.attnotnull AND NOT a.atthasdef AND a.attgenerated = '' AND a.attidentity = ''
       ORDER BY a.attnum`,
      [rel(table)],
    )
  ).rows;
  const values = columns.map((column) => FILL.find(([test]) => test.test(column.type))?.[1]);
  const missing = columns.filter((_column, at) => values[at] === undefined).map((column) => column.type);
  if (missing.length > 0) return `${table}: no value for type ${missing[0]}`;
  const names = columns.map((column) => `"${column.attname}"`).join(", ");
  const sql =
    columns.length === 0
      ? `INSERT INTO ${rel(table)} DEFAULT VALUES`
      : `INSERT INTO ${rel(table)} (${names}) VALUES (${values.map((value, at) => `${value}::${columns[at].type}`).join(", ")})`;
  if ((await insertRow(client, sql)) === null) return null;
  await dropChecks(client, table);
  const refused = await insertRow(client, sql);
  return refused === null ? null : `${table}: ${refused}`;
}

/** Plants the tenancy rows and one generic row in each other table; returns the tables that took none. */
export async function seedProbeRows(url, tables) {
  const client = new Client({ connectionString: url });
  await client.connect();
  const unseeded = [];
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(TENANCY_SEED);
    for (const table of tables) {
      const refused = await seedTable(client, table);
      if (refused) unseeded.push(refused);
    }
    await client.query("COMMIT");
  } finally {
    await client.end();
  }
  return unseeded;
}

/** The privileges the definer role holds on a table: select, insert, delete, and a column it may read and update. */
export async function heldOn(client, table) {
  const has = async (privilege) =>
    (
      await client.query("SELECT has_table_privilege('shoutory_definer', $1, $2) AS held", [
        rel(table),
        privilege,
      ])
    ).rows[0].held;
  const column = await client.query(
    `SELECT a.attname FROM pg_attribute a
     WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped
       AND has_column_privilege('shoutory_definer', a.attrelid, a.attnum, 'UPDATE')
       AND has_column_privilege('shoutory_definer', a.attrelid, a.attnum, 'SELECT')
     ORDER BY a.attnum LIMIT 1`,
    [rel(table)],
  );
  return {
    select: await has("SELECT"),
    insert: await has("INSERT"),
    delete: await has("DELETE"),
    updateColumn: column.rows[0]?.attname ?? null,
  };
}

// Each write is undone, so the next probe meets the same rows. An answer is { rows } or { code, message }.
async function attempt(client, sql) {
  await client.query("SAVEPOINT probe");
  try {
    const done = await client.query(sql);
    return { rows: done.rowCount };
  } catch (error) {
    return { code: error.code, message: error.message };
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT probe");
  }
}

/** What each command does on a table under the current purpose, or null where the role holds no privilege for it. */
export const PROBES = {
  select: async (client, table, held) =>
    held.select
      ? { rows: (await client.query(`SELECT count(*)::int AS n FROM ${rel(table)}`)).rows[0].n }
      : null,
  insert: (client, table, held) =>
    held.insert ? attempt(client, `INSERT INTO ${rel(table)} DEFAULT VALUES`) : null,
  update: (client, table, held) =>
    held.updateColumn
      ? attempt(client, `UPDATE ${rel(table)} SET ${held.updateColumn} = ${held.updateColumn}`)
      : null,
  delete: (client, table, held) => (held.delete ? attempt(client, `DELETE FROM ${rel(table)}`) : null),
};

const show = (answer) => ("code" in answer ? `error ${answer.code}` : `${answer.rows} rows`);

async function probeTables(client, purpose, tables, held) {
  const lines = [];
  for (const table of tables) {
    for (const command of COMMANDS) {
      const answer = await PROBES[command](client, table, held.get(table));
      if (answer !== null) lines.push(`${purpose} | ${table} | ${command} | ${show(answer)}`);
    }
  }
  return lines;
}

/** One line per purpose, table and command where the definer role holds the privilege: what it reaches or how it ends. */
export async function behaviourLines(url, purposes, tables) {
  const client = new Client({ connectionString: url });
  await client.connect();
  const lines = [];
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE shoutory_definer");
    const held = new Map();
    for (const table of tables) held.set(table, await heldOn(client, table));
    for (const purpose of [NONE, EMPTY, ...purposes]) {
      if (purpose !== NONE) {
        await client.query("SELECT set_config('app.job_purpose', $1, true)", [
          purpose === EMPTY ? "" : purpose,
        ]);
      }
      lines.push(...(await probeTables(client, purpose, tables, held)));
    }
  } finally {
    await client.query("ROLLBACK");
    await client.end();
  }
  return lines;
}

const distinct = (rows, key) => [...new Set(rows.map((row) => row[key]))].sort();

async function compare(ref) {
  return withRefDatabases(ref, async ({ old, current }) => {
    const grants = [...(await definerGrants(old)), ...(await definerGrants(current))];
    const purposes = distinct(grants, "purpose");
    const tables = distinct(grants, "table");
    console.log(
      `probing ${purposes.length} purposes on ${tables.length} tables, 4 commands each, on both databases`,
    );
    const unseeded = {};
    for (const [side, url] of [
      ["old", old],
      ["new", current],
    ])
      unseeded[side] = await seedProbeRows(url, tables);
    console.log(
      `unseeded tables, old side (${unseeded.old.length}):\n${unseeded.old.map((line) => `  ${line}`).join("\n")}`,
    );
    console.log(
      `unseeded tables, new side (${unseeded.new.length}):\n${unseeded.new.map((line) => `  ${line}`).join("\n")}`,
    );
    const before = await behaviourLines(old, purposes, tables);
    const after = await behaviourLines(current, purposes, tables);
    console.log(`${before.length} probes on the old side, ${after.length} on the new side`);
    return diffSnapshots({ behaviour: before }, { behaviour: after });
  });
}

async function main(argv) {
  if (argv.length !== 1) {
    console.error("usage: node scripts/definer-behaviour-diff.mjs <ref>");
    return 2;
  }
  try {
    const found = await compare(argv[0]);
    if (Object.keys(found).length === 0) {
      console.log("the definer behaviour is equal");
      return 0;
    }
    const { removed, added } = found.behaviour;
    console.log(`${removed.length} probes only on the old side, ${added.length} only on the new side`);
    for (const line of removed.slice(0, SHOWN)) console.log(`  - ${line}`);
    for (const line of added.slice(0, SHOWN)) console.log(`  + ${line}`);
    return 1;
  } catch (error) {
    console.error(`definer-behaviour-diff: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
