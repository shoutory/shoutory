import type { Client } from "pg";

export interface PlanNode {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Actual Rows"?: number;
  "Actual Loops"?: number;
  "Rows Removed by Filter"?: number;
  "Rows Removed by Index Recheck"?: number;
  Plans?: PlanNode[];
}
export interface Logged {
  "Query Text": string;
  Plan: PlanNode;
}

// As the application connects: no just-in-time compiling, which would change neither the plan nor the rows.
const WATCH = `LOAD 'auto_explain'; SET auto_explain.log_min_duration = 0; SET auto_explain.log_nested_statements = on;
  SET auto_explain.log_analyze = on; SET auto_explain.log_timing = off; SET auto_explain.log_format = json;
  SET auto_explain.log_level = notice; SET client_min_messages = notice; SET jit = off`;

/** The plan of every statement `work` runs on this connection, those inside functions too, with the rows each read. */
export async function plansOf(client: Client, work: () => Promise<unknown>): Promise<Logged[]> {
  const found: Logged[] = [];
  const read = ({ message = "" }) => {
    const at = message.indexOf("plan:");
    if (at >= 0) found.push(JSON.parse(message.slice(at + "plan:".length)) as Logged);
  };
  await client.query(WATCH);
  client.on("notice", read);
  try {
    await work();
  } finally {
    client.off("notice", read);
    await client.query("SET auto_explain.log_min_duration = -1");
  }
  return found;
}

const nodes = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodes)];

const readBy = (node: PlanNode): number =>
  ((node["Actual Rows"] ?? 0) +
    (node["Rows Removed by Filter"] ?? 0) +
    (node["Rows Removed by Index Recheck"] ?? 0)) *
  (node["Actual Loops"] ?? 0);

/** The rows the scans of these plans took from each table, kept or thrown away. */
export function rowsRead(plans: Logged[]): Record<string, number> {
  const read: Record<string, number> = {};
  for (const node of plans.flatMap((plan) => nodes(plan.Plan))) {
    const table = node["Relation Name"];
    if (table === undefined || node["Node Type"] === "ModifyTable") continue;
    read[table] = (read[table] ?? 0) + Math.round(readBy(node));
  }
  return read;
}

/** As a restore or a bulk load leaves them: rows, and no statistics until someone asks for them. */
export async function forgetStatistics(client: Client, tables: string[]): Promise<void> {
  // A partitioned table takes the setting on each of its partitions, and each keeps statistics of its own.
  const all = await client.query<{ name: string; kind: string }>(
    `SELECT c.oid::regclass::text AS name, c.relkind AS kind FROM unnest($1::regclass[]) AS t (oid)
     CROSS JOIN LATERAL (SELECT t.oid UNION SELECT p.relid FROM pg_partition_tree(t.oid) AS p) AS x (oid)
     JOIN pg_class AS c ON c.oid = x.oid`,
    [tables],
  );
  for (const { name, kind } of all.rows)
    if (kind === "r") await client.query(`ALTER TABLE ${name} SET (autovacuum_enabled = false)`);
  await client.query("DELETE FROM pg_statistic WHERE starelid = ANY ($1::regclass[])", [
    all.rows.map((row) => row.name),
  ]);
}
