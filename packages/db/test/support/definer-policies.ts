import type { Pool } from "pg";
// @ts-expect-error the script is plain JavaScript with no declaration file
import { expandPolicy } from "../../../../scripts/catalog-diff.mjs";

export interface DefinerPolicy {
  table: string;
  name: string;
  /** The command letter of the catalog: r, a, w, d or * for all. */
  cmd: string;
  command: string;
  permissive: boolean;
  roles: string[];
  using: string | null;
  check: string | null;
}

export interface DefinerGrant {
  table: string;
  purpose: string;
  command: string;
  /** `<purpose>_<command> on <table>`, the line the pinned lists spell. */
  line: string;
}

const COMMAND: Record<string, string> = { r: "select", a: "insert", w: "update", d: "delete", "*": "all" };

/** Every policy of the definer role on a table of the app schema (partition leaves excluded). */
export async function definerPolicies(pool: Pool): Promise<DefinerPolicy[]> {
  const found = await pool.query(
    `SELECT c.relname AS table_name, p.polname AS name, p.polcmd AS cmd, p.polpermissive AS permissive,
            (SELECT array_agg(CASE WHEN r = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(r) END::text) FROM unnest(p.polroles) r) AS roles,
            pg_get_expr(p.polqual, p.polrelid) AS using_expr, pg_get_expr(p.polwithcheck, p.polrelid) AS check_expr
     FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
     WHERE c.relnamespace = 'app'::regnamespace AND NOT c.relispartition
       AND (SELECT oid FROM pg_roles WHERE rolname = 'shoutory_definer') = ANY (p.polroles)
     ORDER BY c.relname, p.polcmd, p.polname`,
  );
  return found.rows.map((row) => ({
    table: row.table_name as string,
    name: row.name as string,
    cmd: row.cmd as string,
    command: COMMAND[row.cmd as string] as string,
    permissive: row.permissive as boolean,
    roles: row.roles as string[],
    using: row.using_expr as string | null,
    check: row.check_expr as string | null,
  }));
}

/** One grant per purpose, table and command the definer policies hold, read by the parser of the catalog diff. */
export async function definerGrants(
  pool: Pool,
  keep: (grant: DefinerGrant) => boolean = () => true,
): Promise<DefinerGrant[]> {
  const grants = (await definerPolicies(pool)).flatMap((policy) =>
    (
      expandPolicy({
        schema: "app",
        tbl: policy.table,
        name: policy.name,
        cmd: policy.cmd,
        permissive: policy.permissive,
        using_expr: policy.using,
        check_expr: policy.check,
      }) as string[]
    ).map((line) => {
      if (line.startsWith("UNPARSED")) throw new Error(`${policy.table}.${policy.name}: ${line}`);
      const [, command, purpose] = line.split(" | ") as [string, string, string];
      return { table: policy.table, purpose, command, line: `${purpose}_${command} on ${policy.table}` };
    }),
  );
  return grants.filter(keep);
}

/** The pinned tests compare these lines with a literal list. */
export async function definerGrantLines(
  pool: Pool,
  keep: (grant: DefinerGrant) => boolean = () => true,
): Promise<string[]> {
  return (await definerGrants(pool, keep)).map((grant) => grant.line).sort();
}
