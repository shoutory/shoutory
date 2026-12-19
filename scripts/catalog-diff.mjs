#!/usr/bin/env node
// Builds one database from the migration files of a git ref and one from this checkout, reads the same ordered catalog
// query from both and prints every difference.
//
//   node scripts/catalog-diff.mjs <ref> [--policies] [--summary <file>]
//
// With --summary the result is also appended to <file> as Markdown (a heading with the ref and commit, then the report in a
// code fence); nothing is written when the run ends with exit code 2.
//
// With --policies the policies of the shoutory_definer role are compared as one line per table, command and purpose
// (a policy for ALL commands counts as four, and an array of purposes as one line each), and the working tree must
// hold one policy per table and command; every other policy is compared as text, as without the flag.
//
// Needs a running PostgreSQL: SHOUTORY_TEST_ADMIN_URL (a superuser, which also reads the rows that forced row security
// hides from the owner) and SHOUTORY_DATABASE_URL_OWNER (the migration owner), and the compiled db package
// (`pnpm exec tsc -b`), because both databases are built by this checkout's runner. The ref is fetched at depth 1 when
// it is not already in the repository.
//
// Exit codes: 0 the catalogs are equal, 1 they differ, 2 a usage or build error.
//
// Not compared: the `pgboss` schema (the job queue installs it from its own library, not from a migration), dated
// partition leaves (their names carry the day the database was built; the parent, its partition key and the function that
// creates the leaves are compared), the rows of the migration ledger, and generated ids and timestamps of seed rows.
// Roles are compared by name and attributes, minus the throwaway login roles the tests create while a comparison runs.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATIONS = "packages/db/migrations";
const RUNNER = "packages/db/dist/migrate/runner.js";
// The PostgreSQL driver is the one the db package pins; the root package does not list it.
const DRIVER = "pg";
const { Client } = createRequire(new URL("../packages/db/package.json", import.meta.url))(DRIVER);

const SYSTEM = `n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast', 'pgboss')
  AND n.nspname NOT LIKE 'pg\\_temp\\_%' AND n.nspname NOT LIKE 'pg\\_toast\\_temp\\_%'`;
const RELATIONS = "c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f', 'c') AND NOT c.relispartition";
const LOGIN_ROLES = "'shoutory\\_login\\_%'";

// The effective privileges, so a column left at its default and one that spells the same default are equal.
const acl = (column, kind, owner) =>
  `coalesce((SELECT string_agg(a::text, ',' ORDER BY a::text) FROM unnest(coalesce(${column}, acldefault(${kind}, ${owner}))) a), '')`;
// A column of source text is wrapped in two control characters; `collapse` then folds its layout (line breaks and runs
// of spaces) outside quotes only, because the spaces inside a quoted literal are data.
const START = String.fromCharCode(1);
const END = String.fromCharCode(2);
const flat = (expression) => `chr(1) || coalesce(${expression}, '') || chr(2)`;
const MARKED = new RegExp(`${START}([\\s\\S]*?)${END}`, "g");
const QUOTED = /('(?:[^']|'')*'|"(?:[^"]|"")*")/;
function collapse(line) {
  return line.replace(MARKED, (_all, text) =>
    text
      .split(QUOTED)
      .map((part, at) => (at % 2 === 1 ? part : part.replace(/\s+/g, " ")))
      .join(""),
  );
}
const sorted = (column) =>
  `coalesce(array_to_string(ARRAY(SELECT o FROM unnest(${column}) o ORDER BY o), ','), '')`;
const named = (alias) =>
  `(SELECT format('%s.%s', s.nspname, ${alias}.relname) FROM pg_namespace s WHERE s.oid = ${alias}.relnamespace)`;

const roleNames = `(SELECT string_agg(CASE WHEN r = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(r) END, ','
  ORDER BY CASE WHEN r = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(r) END) FROM unnest(p.polroles) r)`;
const DEFINER_ONLY = `p.polroles = ARRAY[(SELECT oid FROM pg_roles WHERE rolname = 'shoutory_definer')]::oid[]`;

// The policy mode leaves the policies of the definer role out of this section; they are compared by purpose instead.
const policiesSql = (withoutDefiner) => `
    SELECT concat_ws(' | ', ${named("c")}, p.polname, p.polpermissive, p.polcmd, ${roleNames},
      ${flat("pg_get_expr(p.polqual, p.polrelid)")}, ${flat("pg_get_expr(p.polwithcheck, p.polrelid)")}) AS line
    FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE ${SYSTEM} AND NOT c.relispartition${withoutDefiner ? ` AND NOT (${DEFINER_ONLY})` : ""}
    ORDER BY 1`;

const DEFINER_POLICIES = `
    SELECT n.nspname AS schema, c.relname AS tbl, p.polname AS name, p.polcmd AS cmd, p.polpermissive AS permissive,
      ${roleNames} AS roles,
      pg_get_expr(p.polqual, p.polrelid) AS using_expr, pg_get_expr(p.polwithcheck, p.polrelid) AS check_expr
    FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE ${SYSTEM} AND NOT c.relispartition AND ${DEFINER_ONLY}
    ORDER BY 1, 2`;

const SECTIONS = {
  relations: `
    SELECT concat_ws(' | ', ${named("c")}, c.relkind, pg_get_userbyid(c.relowner),
      ${acl("c.relacl", `(CASE WHEN c.relkind = 'S' THEN 's' ELSE 'r' END)::"char"`, "c.relowner")},
      c.relrowsecurity, c.relforcerowsecurity, ${sorted("c.reloptions")}, c.relpersistence, c.relreplident,
      coalesce(am.amname, ''), coalesce(pg_get_partkeydef(c.oid), '')) AS line
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace LEFT JOIN pg_am am ON am.oid = c.relam
    WHERE ${SYSTEM} AND ${RELATIONS}
    ORDER BY 1`,
  columns: `
    SELECT concat_ws(' | ', ${named("c")}, lpad((row_number() OVER (PARTITION BY c.oid ORDER BY a.attnum))::text, 4, '0'),
      a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, a.attidentity, a.attgenerated,
      coalesce(a.attstattarget::text, ''), a.attstorage, a.attcompression::int, coalesce(co.collname, ''),
      ${flat("pg_get_expr(d.adbin, d.adrelid)")},
      coalesce((SELECT string_agg(x::text, ',' ORDER BY x::text) FROM unnest(a.attacl) x), ''),
      ${sorted("a.attoptions")}) AS line
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    LEFT JOIN pg_collation co ON co.oid = a.attcollation
      AND a.attcollation <> (SELECT t.typcollation FROM pg_type t WHERE t.oid = a.atttypid)
    WHERE ${SYSTEM} AND ${RELATIONS} AND a.attnum > 0 AND NOT a.attisdropped
    ORDER BY 1`,
  default_privileges: `
    SELECT concat_ws(' | ', pg_get_userbyid(d.defaclrole), coalesce(n.nspname, ''), d.defaclobjtype,
      coalesce((SELECT string_agg(x::text, ',' ORDER BY x::text) FROM unnest(d.defaclacl) x), '')) AS line
    FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace
    ORDER BY 1`,
  policies: policiesSql(false),
  constraints: `
    SELECT concat_ws(' | ', coalesce(${named("c")}, 'domain ' || t.typname), k.conname, k.contype,
      ${flat("pg_get_constraintdef(k.oid)")}, k.convalidated, k.condeferrable, k.condeferred, k.conenforced,
      k.connoinherit, k.conperiod, k.confupdtype, k.confdeltype, k.confmatchtype) AS line
    FROM pg_constraint k JOIN pg_namespace n ON n.oid = k.connamespace
    LEFT JOIN pg_class c ON c.oid = k.conrelid LEFT JOIN pg_type t ON t.oid = k.contypid
    WHERE ${SYSTEM} AND NOT coalesce(c.relispartition, false)
    ORDER BY 1`,
  indexes: `
    SELECT concat_ws(' | ', ${named("t")}, ic.relname, ${flat("pg_get_indexdef(i.indexrelid)")}, i.indisvalid,
      i.indisunique, i.indnullsnotdistinct, i.indimmediate, i.indisreplident, i.indisready, i.indislive,
      i.indisclustered, i.indisexclusion, ${sorted("ic.reloptions")}) AS line
    FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid JOIN pg_class t ON t.oid = i.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE ${SYSTEM} AND NOT t.relispartition AND NOT ic.relispartition
    ORDER BY 1`,
  triggers: `
    SELECT concat_ws(' | ', ${named("c")}, t.tgname, t.tgenabled, t.tgtype,
      coalesce((SELECT string_agg(a.attname, ',' ORDER BY a.attname) FROM pg_attribute a
        WHERE a.attrelid = t.tgrelid AND a.attnum = ANY (t.tgattr)), ''),
      t.tgqual IS NOT NULL, ${flat("pg_get_triggerdef(t.oid)")}) AS line
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE NOT t.tgisinternal AND ${SYSTEM} AND NOT c.relispartition
    ORDER BY 1`,
  views: `
    SELECT concat_ws(' | ', ${named("c")}, c.relkind, pg_get_userbyid(c.relowner), ${sorted("c.reloptions")},
      ${flat("pg_get_viewdef(c.oid)")}) AS line
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE ${SYSTEM} AND c.relkind IN ('v', 'm')
    ORDER BY 1`,
  rules: `
    SELECT concat_ws(' | ', r.schemaname || '.' || r.tablename, r.rulename, ${flat("r.definition")}) AS line
    FROM pg_rules r WHERE r.schemaname NOT IN ('pg_catalog', 'information_schema', 'pgboss')
    ORDER BY 1`,
  comments: `
    SELECT concat_ws(' | ', pg_describe_object(d.classoid, d.objoid, d.objsubid), d.description) AS line
    FROM pg_description d
    WHERE d.objoid >= 16384 AND pg_describe_object(d.classoid, d.objoid, d.objsubid) NOT LIKE '%pgboss.%'
    ORDER BY 1`,
  types: `
    SELECT concat_ws(' | ', n.nspname || '.' || t.typname, t.typtype, pg_get_userbyid(t.typowner),
      ${acl("t.typacl", "'T'", "t.typowner")}, coalesce(format_type(t.typbasetype, t.typtypmod), ''), t.typnotnull,
      coalesce(t.typdefault, ''), coalesce(co.collname, ''),
      coalesce((SELECT string_agg(e.enumlabel::text, ',' ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = t.oid), ''),
      coalesce((SELECT string_agg(a.attname || ':' || format_type(a.atttypid, a.atttypmod), ',' ORDER BY a.attnum)
        FROM pg_attribute a WHERE a.attrelid = t.typrelid AND a.attnum > 0 AND NOT a.attisdropped), '')) AS line
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace LEFT JOIN pg_class c ON c.oid = t.typrelid
    LEFT JOIN pg_collation co ON co.oid = t.typcollation AND t.typtype = 'd'
    WHERE ${SYSTEM} AND t.typcategory <> 'A' AND (t.typrelid = 0 OR c.relkind = 'c')
    ORDER BY 1`,
  sequences: `
    SELECT concat_ws(' | ', ${named("c")}, format_type(s.seqtypid, NULL), s.seqstart, s.seqincrement, s.seqmax,
      s.seqmin, s.seqcache, s.seqcycle,
      coalesce((SELECT ${named("tc")} || '.' || a.attname FROM pg_depend d
        JOIN pg_class tc ON tc.oid = d.refobjid
        JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
        WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.refclassid = 'pg_class'::regclass
          AND d.deptype IN ('a', 'i') LIMIT 1), '')) AS line
    FROM pg_sequence s JOIN pg_class c ON c.oid = s.seqrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE ${SYSTEM}
    ORDER BY 1`,
  statistics: `
    SELECT concat_ws(' | ', n.nspname || '.' || s.stxname, ${named("c")}, pg_get_userbyid(s.stxowner),
      ${flat("pg_get_statisticsobjdef(s.oid)")}) AS line
    FROM pg_statistic_ext s JOIN pg_class c ON c.oid = s.stxrelid JOIN pg_namespace n ON n.oid = s.stxnamespace
    WHERE ${SYSTEM}
    ORDER BY 1`,
  functions: `
    SELECT concat_ws(' | ', n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
      p.prokind, pg_get_userbyid(p.proowner), p.prosecdef, p.provolatile, p.proparallel, p.proleakproof,
      p.proisstrict, p.procost, p.prorows, l.lanname, ${sorted("p.proconfig")},
      ${acl("p.proacl", "'f'", "p.proowner")}, ${flat("pg_get_function_arguments(p.oid)")},
      ${flat("pg_get_function_result(p.oid)")}, p.prosupport::text, coalesce(p.probin, ''),
      encode(sha256(convert_to(p.prosrc, 'UTF8')), 'hex'), length(p.prosrc)) AS line
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_language l ON l.oid = p.prolang
    WHERE ${SYSTEM}
    ORDER BY 1`,
  schemas: `
    SELECT concat_ws(' | ', n.nspname, pg_get_userbyid(n.nspowner), ${acl("n.nspacl", "'n'", "n.nspowner")}) AS line
    FROM pg_namespace n
    WHERE ${SYSTEM}
    ORDER BY 1`,
  roles: `
    SELECT concat_ws(' | ', r.rolname, r.rolsuper, r.rolinherit, r.rolcreaterole, r.rolcreatedb, r.rolcanlogin,
      r.rolreplication, r.rolbypassrls, r.rolconnlimit, ${sorted("r.rolconfig")}) AS line
    FROM pg_roles r
    WHERE r.rolname NOT LIKE 'pg\\_%' AND r.rolname NOT LIKE ${LOGIN_ROLES}
    ORDER BY 1`,
  memberships: `
    SELECT concat_ws(' | ', pg_get_userbyid(m.roleid), pg_get_userbyid(m.member), pg_get_userbyid(m.grantor),
      m.admin_option, m.inherit_option, m.set_option) AS line
    FROM pg_auth_members m
    WHERE pg_get_userbyid(m.roleid) NOT LIKE 'pg\\_%' AND pg_get_userbyid(m.member) NOT LIKE ${LOGIN_ROLES}
    ORDER BY 1`,
  settings: `
    SELECT concat_ws(' | ', coalesce(pg_get_userbyid(nullif(s.setrole, 0)), ''), ${sorted("s.setconfig")}) AS line
    FROM pg_db_role_setting s WHERE s.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database())
    ORDER BY 1`,
  extensions: `
    SELECT concat_ws(' | ', e.extname, e.extversion, n.nspname) AS line
    FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
    ORDER BY 1`,
  other_objects: `
    SELECT pg_describe_object(o.classid, o.objid, 0) AS line FROM (
      SELECT 'pg_operator'::regclass AS classid, oid AS objid FROM pg_operator WHERE oid >= 16384
      UNION ALL SELECT 'pg_cast'::regclass, oid FROM pg_cast WHERE oid >= 16384
      UNION ALL SELECT 'pg_collation'::regclass, oid FROM pg_collation WHERE oid >= 16384
      UNION ALL SELECT 'pg_conversion'::regclass, oid FROM pg_conversion WHERE oid >= 16384
      UNION ALL SELECT 'pg_language'::regclass, oid FROM pg_language WHERE oid >= 16384
      UNION ALL SELECT 'pg_event_trigger'::regclass, oid FROM pg_event_trigger
      UNION ALL SELECT 'pg_publication'::regclass, oid FROM pg_publication
      UNION ALL SELECT 'pg_foreign_server'::regclass, oid FROM pg_foreign_server
      UNION ALL SELECT 'pg_ts_config'::regclass, oid FROM pg_ts_config WHERE oid >= 16384
      UNION ALL SELECT 'pg_ts_dict'::regclass, oid FROM pg_ts_dict WHERE oid >= 16384
    ) o
    ORDER BY 1`,
};

// The policy mode compares the policies of the definer role as one line per table, command and purpose, with whether a
// row changed by an UPDATE may keep that purpose. A policy names one purpose as a literal or several as an array.
const PURPOSE_TEST =
  /^\(\( SELECT app\.job_purpose\(\) AS job_purpose\) = (?:'([a-z0-9_]+)'::text|ANY \('\{((?:[a-z0-9_]+|"null")(?:,(?:[a-z0-9_]+|"null"))*)\}'::text\[\]\))\)$/;
const COMMAND_NAMES = { r: "select", a: "insert", w: "update", d: "delete" };

function purposesOf(expression) {
  const found = PURPOSE_TEST.exec(expression ?? "");
  if (!found) return null;
  // Array output quotes the one purpose that reads as a null element.
  return found[1] ? [found[1]] : found[2].replaceAll('"', "").split(",");
}

/** The lines of one policy of the definer role; a policy of another shape gives one UNPARSED line. */
export function expandPolicy(row) {
  const using = purposesOf(row.using_expr);
  const hasCheck = row.check_expr !== null;
  const check = row.check_expr === "false" ? [] : hasCheck ? purposesOf(row.check_expr) : using;
  const lines = [];
  for (const cmd of row.cmd === "*" ? ["r", "a", "w", "d"] : [row.cmd]) {
    const purposes = cmd === "a" && hasCheck ? check : using;
    const readable = COMMAND_NAMES[cmd] && purposes && (cmd !== "w" || check);
    if (!readable) {
      return [
        `UNPARSED | ${row.schema}.${row.tbl} | ${row.name} | ${row.cmd} | ${row.using_expr} | ${row.check_expr}`,
      ];
    }
    lines.push(...purposeLines(`${row.schema}.${row.tbl}`, cmd, purposes, check));
  }
  return lines;
}

function purposeLines(table, cmd, purposes, check) {
  return purposes.map(
    (purpose) => `${table} | ${COMMAND_NAMES[cmd]} | ${purpose} | ${cmd === "w" && check.includes(purpose)}`,
  );
}

/** What the working tree must hold on top: one policy per table and command, named for it, with an array of purposes. */
export function shapeProblems(rows) {
  const seen = new Set();
  const problems = [];
  for (const row of rows) {
    const command = COMMAND_NAMES[row.cmd];
    const key = `${row.schema}.${row.tbl}/${command}`;
    const hasCheck = row.check_expr !== null;
    const wanted = {
      name: command && row.name === `${row.tbl}_definer_${command}`,
      once: !seen.has(key),
      permissive: row.permissive,
      array: [row.using_expr, row.check_expr].every((text) => text === null || !PURPOSE_TEST.exec(text)?.[1]),
      check: hasCheck === (command === "insert" || command === "update"),
    };
    seen.add(key);
    for (const [what, held] of Object.entries(wanted)) {
      if (!held) problems.push(`NOT MERGED | ${row.schema}.${row.tbl} | ${row.name} | ${what}`);
    }
  }
  return problems;
}

const quoted = (name) => `"${name.replaceAll('"', '""')}"`;
const VOLATILE_DEFAULT =
  /(now\(\)|clock_timestamp|current_timestamp|statement_timestamp|transaction_timestamp|gen_random_uuid|uuidv[0-9]|nextval|random\()/i;
const CLOCK_DEFAULT =
  /(now\(\)|clock_timestamp|current_timestamp|statement_timestamp|transaction_timestamp)/i;
const UUID = /^([0-9a-f]{8})-([0-9a-f]{4})-([1-8])[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const FILLED = "<filled by the default>";
const BUILD_SLACK_MS = 3_600_000;

// A column whose default is a clock or a random id holds a value that differs on every build, unless the seed wrote the
// value itself. A value counts as filled by the default only when it looks like one: a clock value inside the window
// in which the migrations ran, a random (version 4) uuid, or a version 7 uuid made inside that window. Anything else was
// written by the seed and is compared. A seed that writes a random-looking uuid of its own is the one case this misses.
function filledByDefault(value, fill, window) {
  if (typeof value !== "string") return false;
  const inWindow = (ms) => ms >= window.from && ms <= window.to;
  if (/random\(/i.test(fill) && !/gen_random_uuid/i.test(fill)) return true;
  if (/gen_random_uuid|uuidv4/i.test(fill)) return UUID.exec(value)?.[3] === "4";
  if (/uuidv7/i.test(fill)) {
    const found = UUID.exec(value);
    return found?.[3] === "7" && inWindow(Number.parseInt(found[1] + found[2], 16));
  }
  if (CLOCK_DEFAULT.test(fill)) return inWindow(Date.parse(value));
  return false;
}

function markFilled(body, fills, window) {
  const row = { ...body };
  for (const [column, fill] of fills) {
    if (filledByDefault(row[column], fill, window)) row[column] = FILLED;
  }
  return row;
}

// The window of the build: from an hour before the first file was recorded (the first file ran before it was recorded)
// to now.
async function buildWindow(client) {
  const { rows } = await client.query(
    "SELECT min(applied_at) AS first, clock_timestamp() AS last FROM app.schema_migrations",
  );
  return { from: rows[0].first.getTime() - BUILD_SLACK_MS, to: rows[0].last.getTime() };
}

// A table with rows after a migrate holds seed data. A row is compared by every column; a value that the default filled
// is replaced by a marker, and rows are put in the order of the first unique index made only of columns that no default
// fills with a changing value.
async function seedRows(client) {
  const window = await buildWindow(client);
  const tables = (
    await client.query(`
      SELECT c.oid, n.nspname, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE ${SYSTEM} AND c.relkind IN ('r', 'p') AND NOT c.relispartition
        AND NOT (n.nspname = 'app' AND c.relname = 'schema_migrations')
      ORDER BY 2, 3`)
  ).rows;
  const lines = [];
  for (const table of tables) {
    const name = `${quoted(table.nspname)}.${quoted(table.relname)}`;
    if ((await client.query(`SELECT 1 FROM ${name} LIMIT 1`)).rowCount === 0) continue;
    const columns = (
      await client.query(
        `SELECT a.attnum, a.attname, coalesce(pg_get_expr(d.adbin, d.adrelid), '') AS fill FROM pg_attribute a
         LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
         WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
        [table.oid],
      )
    ).rows;
    const generated = new Set(columns.filter((c) => VOLATILE_DEFAULT.test(c.fill)).map((c) => c.attname));
    const fills = new Map(columns.filter((c) => generated.has(c.attname)).map((c) => [c.attname, c.fill]));
    const byNumber = new Map(columns.map((c) => [c.attnum, c.attname]));
    const uniques = (
      await client.query(
        `SELECT i.indkey::int2[] AS keys FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
         WHERE i.indrelid = $1 AND i.indisunique AND i.indpred IS NULL AND i.indisvalid
         ORDER BY i.indisprimary DESC, ic.relname`,
        [table.oid],
      )
    ).rows;
    const key = uniques
      .map((u) => u.keys.map((n) => byNumber.get(n)))
      .find((names) => names.length > 0 && names.every((n) => n && !generated.has(n)));
    const order = (key ?? []).map(quoted).join(", ");
    const rows = (
      await client.query(`SELECT to_jsonb(t) AS body FROM ${name} t ORDER BY ${order ? `${order}, ` : ""}1`)
    ).rows.map((row) => ({ body: JSON.stringify(markFilled(row.body, fills, window)) }));
    lines.push(
      `${table.nspname}.${table.relname} | key (${(key ?? ["none"]).join(",")}) | ${rows.length} rows`,
      ...rows.map(
        (row, at) => `${table.nspname}.${table.relname} | ${String(at).padStart(6, "0")} | ${row.body}`,
      ),
    );
  }
  return lines;
}

async function definerPolicyRows(client) {
  const tidy = (text) => (text === null ? null : collapse(`${START}${text}${END}`));
  return (await client.query(DEFINER_POLICIES)).rows.map((row) => ({
    ...row,
    using_expr: tidy(row.using_expr),
    check_expr: tidy(row.check_expr),
  }));
}

/** The table, command, purpose and check of every purpose the definer role's policies of one database name. */
export async function definerGrants(url) {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    return (await definerPolicyRows(client)).flatMap(expandPolicy).map((line) => {
      const [table, command, purpose, allowed] = line.split(" | ");
      // A table of the app schema is named bare; one of another schema keeps its schema.
      return { table: table.replace(/^app\./, ""), command, purpose, checkAllowed: allowed === "true" };
    });
  } finally {
    await client.end();
  }
}

async function definerPolicyLines(client, shape) {
  const rows = await definerPolicyRows(client);
  return {
    definer_policies: rows.flatMap(expandPolicy).sort(),
    ...(shape ? { policy_shape: shapeProblems(rows) } : {}),
  };
}

/**
 * Every section of one database as lines of text, read in one read-only transaction. With `policies` the policies of the
 * definer role are read as one line per table, command and purpose; `shape` also asks that they be one merged policy per
 * table and command.
 */
export async function snapshot(url, { policies = false, shape = false } = {}) {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const found = {};
    for (const [name, sql] of Object.entries(
      policies ? { ...SECTIONS, policies: policiesSql(true) } : SECTIONS,
    )) {
      try {
        found[name] = (await client.query(sql)).rows.map((row) => collapse(row.line));
      } catch (error) {
        throw new Error(`section ${name}: ${error.message}`, { cause: error });
      }
    }
    if (policies) Object.assign(found, await definerPolicyLines(client, shape));
    found.seed_rows = await seedRows(client);
    await client.query("COMMIT");
    return found;
  } finally {
    await client.end();
  }
}

/** The lines only one side holds, per section; a section with no difference is absent. */
export function diffSnapshots(old, current) {
  const found = {};
  for (const name of new Set([...Object.keys(old), ...Object.keys(current)])) {
    const counts = new Map();
    for (const line of old[name] ?? []) counts.set(line, (counts.get(line) ?? 0) + 1);
    const added = [];
    for (const line of current[name] ?? []) {
      const left = counts.get(line) ?? 0;
      if (left > 0) counts.set(line, left - 1);
      else added.push(line);
    }
    const removed = [...counts].flatMap(([line, left]) => Array(left).fill(line));
    if (removed.length > 0 || added.length > 0) found[name] = { removed, added };
  }
  return found;
}

// The objects that moving the definer policies into a registry adds or removes, as the exact lines of their sections
// (control marks and trailing blanks left out). The policy mode does not report them; a line that differs from one of
// them in any field, an owner or a privilege included, is still reported. A function is compared without its body hash
// and length, which change with every edit of its text.
const REGISTRY_FIELDS = (rest) => ["app.definer_purposes", ...rest].join(" | ");
const REGISTRY_LINES = {
  relations: [
    REGISTRY_FIELDS([
      "r",
      "shoutory_owner",
      "shoutory_owner=arwdDxtm/shoutory_owner",
      "f",
      "f",
      "",
      "p",
      "d",
      "heap",
    ]),
  ],
  columns: [
    ["0001", "table_name", "text", "t", "", "", "", "x", "0", "", "", "", ""],
    ["0002", "command", "text", "t", "", "", "", "x", "0", "", "", "", ""],
    ["0003", "purpose", "text", "t", "", "", "", "x", "0", "", "", "", ""],
    ["0004", "check_allowed", "boolean", "t", "", "", "", "p", "0", "", "false", "", ""],
  ].map(REGISTRY_FIELDS),
  constraints: [
    [
      "definer_purposes_check_allowed_check",
      "c",
      "CHECK (((NOT check_allowed) OR (command = 'update'::text)))",
    ],
    ["definer_purposes_check_allowed_not_null", "n", "NOT NULL check_allowed"],
    [
      "definer_purposes_command_check",
      "c",
      "CHECK ((command = ANY (ARRAY['select'::text, 'insert'::text, 'update'::text, 'delete'::text])))",
    ],
    ["definer_purposes_command_not_null", "n", "NOT NULL command"],
    ["definer_purposes_pkey", "p", "PRIMARY KEY (table_name, command, purpose)"],
    ["definer_purposes_purpose_check", "c", "CHECK ((purpose ~ '^[a-z0-9_]+$'::text))"],
    ["definer_purposes_purpose_not_null", "n", "NOT NULL purpose"],
    ["definer_purposes_table_name_not_null", "n", "NOT NULL table_name"],
  ].map(([name, kind, text]) =>
    REGISTRY_FIELDS([name, kind, text, "t", "f", "f", "t", kind === "p" ? "t" : "f", "f", " ", " ", " "]),
  ),
  indexes: [
    REGISTRY_FIELDS([
      "definer_purposes_pkey",
      "CREATE UNIQUE INDEX definer_purposes_pkey ON app.definer_purposes USING btree (table_name, command, purpose)",
      "t",
      "t",
      "f",
      "t",
      "f",
      "t",
      "t",
      "f",
      "f",
    ]),
  ],
  comments: [
    "table app.definer_purposes | The purposes under which the definer role may read, insert, update or delete a table; check_allowed marks an update purpose that may keep the changed row.",
  ],
  functions: [
    "app.grant_purposes(IN tbl text, IN cmd text, IN purposes text[]) | p | shoutory_owner | f | v | u | f | f | 100 | 0 | plpgsql | search_path=pg_catalog, pg_temp | shoutory_owner=X/shoutory_owner | IN tbl text, IN cmd text, IN purposes text[] |  | - |",
    "app.rebuild_definer_policies(IN tbl text) | p | shoutory_owner | f | v | u | f | f | 100 | 0 | plpgsql | search_path=pg_catalog, pg_temp | shoutory_owner=X/shoutory_owner | IN tbl text |  | - |",
  ],
};

// Empty trailing fields are left out of both sides, so a line compares by its filled fields.
const plainLine = (line) =>
  line
    .replaceAll("\u0001", "")
    .replaceAll("\u0002", "")
    .replace(/ \| [0-9a-f]{64} \| \d+$/, "")
    .replace(/[\s|]+$/, "");

/** The differences of a comparison without the registry objects (see REGISTRY_LINES) that the old set cannot hold. */
export function withoutRegistryObjects(found) {
  const kept = {};
  for (const [name, { removed, added }] of Object.entries(found)) {
    const exempt = new Set((REGISTRY_LINES[name] ?? []).map(plainLine));
    // The registry's own rows are new on the working-tree side only; the definer policy lines, equal on both sides,
    // are what shows that they say the same as the policies they replace.
    const isRegistryRow = (line) => name === "seed_rows" && line.startsWith("app.definer_purposes | ");
    const rest = {
      removed: removed.filter((line) => !exempt.has(plainLine(line))),
      added: added.filter((line) => !exempt.has(plainLine(line)) && !isRegistryRow(line)),
    };
    if (rest.removed.length > 0 || rest.added.length > 0) kept[name] = rest;
  }
  return kept;
}

const SHOWN = 25;
const clip = (line) => (line.length > 400 ? `${line.slice(0, 400)} ...` : line);

function report(found) {
  const out = [];
  for (const [name, { removed, added }] of Object.entries(found)) {
    out.push(
      `section ${name}: ${removed.length} only in the old set, ${added.length} only in the working tree`,
    );
    for (const line of removed.slice(0, SHOWN)) out.push(`  - ${clip(line)}`);
    for (const line of added.slice(0, SHOWN)) out.push(`  + ${clip(line)}`);
  }
  return out;
}

const git = (...args) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 }).trim();

// A commit the repository does not hold is fetched at depth 1 from origin; the fetch carries no credentials, so it works
// only while the repository is public.
function resolveCommit(ref) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(ref)) throw new Error(`not a usable ref: ${ref}`);
  try {
    return git("rev-parse", "--verify", "--quiet", `${ref}^{commit}`);
  } catch {
    git("fetch", "--depth", "1", "origin", ref);
    return git("rev-parse", "--verify", "FETCH_HEAD^{commit}");
  }
}

function writeRefMigrations(commit, into) {
  const paths = git("ls-tree", "-r", "--name-only", commit, "--", MIGRATIONS)
    .split("\n")
    .filter((path) => path.endsWith(".sql"));
  if (paths.length === 0) throw new Error(`${commit} holds no migration files`);
  for (const path of paths) {
    const blob = execFileSync("git", ["cat-file", "blob", `${commit}:${path}`], {
      cwd: root,
      maxBuffer: 1 << 28,
    });
    writeFileSync(join(into, basename(path)), blob);
  }
  return paths.map((path) => basename(path)).sort();
}

const withDatabase = (url, name) => {
  const parsed = new URL(url);
  parsed.pathname = `/${name}`;
  return parsed.toString();
};
const need = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

async function admin(url, sql) {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

/** A database migrated from a folder of files: the superuser URL to read it with, and the call that drops it. */
async function createDatabase(migrate, folder, label) {
  const adminUrl = need("SHOUTORY_TEST_ADMIN_URL");
  const name = `catalog_diff_${label}_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  await admin(adminUrl, `CREATE DATABASE ${quoted(name)} OWNER shoutory_owner`);
  const drop = () => admin(adminUrl, `DROP DATABASE IF EXISTS ${quoted(name)} WITH (FORCE)`);
  try {
    await migrate(withDatabase(need("SHOUTORY_DATABASE_URL_OWNER"), name), folder);
    return { url: withDatabase(adminUrl, name), drop };
  } catch (error) {
    await drop();
    throw error;
  }
}

/** Builds the database of a ref and the one of this checkout, runs `use` on their URLs and drops both. */
export async function withRefDatabases(ref, use) {
  const runner = join(root, RUNNER);
  if (!existsSync(runner)) throw new Error(`${RUNNER} is missing; run "pnpm exec tsc -b" first`);
  const { migrateDatabase } = await import(pathToFileURL(runner).href);
  const commit = resolveCommit(ref);
  const scratch = mkdtempSync(join(tmpdir(), "catalog-diff-"));
  const built = [];
  try {
    const oldDir = join(scratch, "old");
    mkdirSync(oldDir);
    const oldFiles = writeRefMigrations(commit, oldDir);
    const currentFiles = readdirSync(join(root, MIGRATIONS))
      .filter((file) => file.endsWith(".sql"))
      .sort();
    console.log(
      `old set: ${ref} (${commit}), ${oldFiles.length} files:\n${oldFiles.map((f) => `  ${f}`).join("\n")}`,
    );
    console.log(
      `working tree: ${currentFiles.length} files:\n${currentFiles.map((f) => `  ${f}`).join("\n")}`,
    );
    built.push(await createDatabase(migrateDatabase, oldDir, "old"));
    built.push(await createDatabase(migrateDatabase, join(root, MIGRATIONS), "new"));
    return await use({ old: built[0].url, current: built[1].url, commit });
  } finally {
    await Promise.all(built.map((database) => database.drop()));
    rmSync(scratch, { recursive: true, force: true });
  }
}

function describeQueries(policies) {
  console.log(
    "not compared: dated partition leaves (the parents and the function that makes the leaves are), the pgboss schema, the migration ledger rows",
  );
  console.log("queries run on both databases:");
  for (const [name, sql] of Object.entries(SECTIONS)) console.log(`-- section ${name}${sql}`);
  console.log(
    "-- section seed_rows: one count and one ordered read per table that has rows (built from the catalog)",
  );
  if (policies)
    console.log(`-- definer policies, one line per table, command and purpose${DEFINER_POLICIES}`);
}

async function compare(ref, policies) {
  return withRefDatabases(ref, async ({ old, current, commit }) => {
    describeQueries(policies);
    const before = await snapshot(old, { policies });
    const after = await snapshot(current, { policies, shape: policies });
    const found = diffSnapshots(before, after);
    return { found: policies ? withoutRegistryObjects(found) : found, commit };
  });
}

/** The Markdown of one comparison: a heading naming the ref and commit, then the report in a fence no catalog line can close. */
export function summaryOf(ref, commit, found) {
  const text = Object.keys(found).length === 0 ? "the catalogs are equal" : report(found).join("\n");
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `## catalog diff: ${ref} (${commit})\n\n${fence}\n${text}\n${fence}\n`;
}

function parseArguments(argv) {
  const refs = [];
  let policies = false;
  let summary;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--policies") policies = true;
    else if (argv[i] === "--summary") {
      summary = argv[++i];
      if (!summary) return undefined;
    } else refs.push(argv[i]);
  }
  if (refs.length !== 1) return undefined;
  return { ref: refs[0], policies, summary };
}

async function main(argv) {
  const parsed = parseArguments(argv);
  if (!parsed) {
    console.error("usage: node scripts/catalog-diff.mjs <ref> [--policies] [--summary <file>]");
    return 2;
  }
  try {
    const { found, commit } = await compare(parsed.ref, parsed.policies);
    const differs = Object.keys(found).length > 0;
    console.log(differs ? report(found).join("\n") : "the catalogs are equal");
    if (parsed.summary) appendFileSync(parsed.summary, summaryOf(parsed.ref, commit, found));
    return differs ? 1 : 0;
  } catch (error) {
    console.error(`catalog-diff: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
