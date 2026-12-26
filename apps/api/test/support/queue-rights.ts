import type { TestDatabase } from "@shoutory/db/testing";

const ALL = ["SELECT", "INSERT", "UPDATE", "DELETE"];
const PRIVILEGES = [...ALL, "TRUNCATE", "REFERENCES", "TRIGGER", "MAINTAIN"];
const EVERY_COLUMN = "every column";

// Every table of the queue's schema and what a running instance needs on it. A table a later release of the
// library adds gets nothing until it is listed here and in the install's grants.
const TABLE_RIGHTS: Record<string, readonly string[]> = {
  bam: ["SELECT"],
  instance: ALL,
  job: ALL,
  job_common: ALL,
  job_dependency: ["SELECT", "DELETE"],
  // INSERT because the library's scheduler makes its own queue at every start, and the worker its providers'.
  queue: ["SELECT", "INSERT"],
  queue_stats: ["SELECT"],
  schedule: ALL,
  subscription: ["SELECT"],
  version: ["SELECT"],
  warning: ["SELECT"],
};
// The columns it may update where it may not update the whole row: the library's upkeep writes these only.
const COLUMN_UPDATES: Record<string, readonly string[]> = {
  version: ["cron_on", "flow_on", "monitor_backoff_on", "reindex_on"],
  queue: [
    "active_count",
    "blocked_count",
    "deferred_count",
    "failed_count",
    "maintain_on",
    "monitor_claim_on",
    "monitor_on",
    "queued_count",
    "ready_count",
    "ready_history",
    "retained_count",
    "retained_on",
    "singletons_active",
    "total_count",
  ],
};

export interface Held {
  readonly rights: readonly string[];
  readonly inserts: string | readonly string[];
  readonly updates: string | readonly string[];
}

export const EXPECTED_RIGHTS: Record<string, Held> = Object.fromEntries(
  Object.entries(TABLE_RIGHTS).map(([table, rights]) => [
    table,
    {
      rights,
      inserts: rights.includes("INSERT") ? EVERY_COLUMN : [],
      updates: rights.includes("UPDATE") ? EVERY_COLUMN : (COLUMN_UPDATES[table] ?? []),
    },
  ]),
);

// Partitions are reached through their parent; `job_common` is the one the worker is also granted by name.
const HELD = `SELECT c.relname::text AS name,
    ARRAY(SELECT p FROM unnest($1::text[]) AS p WHERE has_table_privilege('shoutory_worker', c.oid, p)) AS rights,
    count(*)::int AS columns,
    coalesce(array_agg(a.attname::text ORDER BY a.attname)
      FILTER (WHERE has_column_privilege('shoutory_worker', c.oid, a.attnum, 'INSERT')), '{}') AS inserts,
    coalesce(array_agg(a.attname::text ORDER BY a.attname)
      FILTER (WHERE has_column_privilege('shoutory_worker', c.oid, a.attnum, 'UPDATE')), '{}') AS updates
  FROM pg_class AS c JOIN pg_attribute AS a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
  WHERE c.relnamespace = 'pgboss'::regnamespace AND c.relkind IN ('r', 'p')
    AND (NOT c.relispartition OR c.relname = 'job_common')
  GROUP BY c.oid, c.relname`;

interface Row {
  readonly name: string;
  readonly rights: string[];
  readonly columns: number;
  readonly inserts: string[];
  readonly updates: string[];
}

/** What the worker role holds on each table of the queue's schema, in the shape of `EXPECTED_RIGHTS`. */
export async function heldRights(db: TestDatabase): Promise<Record<string, Held>> {
  const { rows } = await db.pool("owner").query<Row>(HELD, [PRIVILEGES]);
  return Object.fromEntries(
    rows.map(({ name, rights, columns, inserts, updates }) => {
      const named = (held: string[]) => (held.length === columns ? EVERY_COLUMN : held);
      return [name, { rights, inserts: named(inserts), updates: named(updates) }];
    }),
  );
}
