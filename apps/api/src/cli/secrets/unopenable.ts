import { EnvelopeError, open } from "@shoutory/core/crypto";
import type { KeyProvider } from "@shoutory/core/keys";
import type { AppPool } from "@shoutory/db/pool";
import { type Row, SEALED_TABLES, type SealedTable, sealedRows, storedOf } from "./sealed-tables.js";

const PAGE = 500;

interface Tally {
  closed: number;
  all: number;
}

function opens(table: SealedTable, row: Row, keys: KeyProvider): boolean {
  try {
    const aad = table.aadOf(row, table.generationOf(row));
    open(storedOf(row, table.prefix), aad, keys, table.saltOf?.(row));
    return true;
  } catch (error) {
    if (!(error instanceof EnvelopeError)) throw error;
    return false;
  }
}

// Every row is opened: rows saved since a key was replaced open, and say nothing about the older ones.
async function tallyOf(
  pool: AppPool,
  table: SealedTable,
  keys: KeyProvider,
  ids: ReadonlySet<string>,
): Promise<Map<string, Tally>> {
  const found = new Map<string, Tally>();
  let after: string | null = null;
  for (;;) {
    const rows = await sealedRows(pool, table, { limit: PAGE, but: "", after });
    const last = rows.at(-1);
    if (!last) return found;
    for (const row of rows) {
      const keyId = row[`${table.prefix}key_id`] as string;
      if (!ids.has(keyId)) continue;
      const tally = found.get(keyId) ?? { closed: 0, all: 0 };
      found.set(keyId, tally);
      tally.all += 1;
      if (!opens(table, row, keys)) tally.closed += 1;
    }
    after = last.id;
  }
}

/**
 * For each key id among `ids` with a sealed row that the loaded key does not open: the kinds it happens in, each as
 * `kind <closed> of <all>`. Reads only, and answers no row's or workspace's id.
 */
export async function closedKinds(
  pool: AppPool,
  keys: KeyProvider,
  ids: readonly string[],
): Promise<Map<string, string[]>> {
  const closed = new Map<string, string[]>();
  const wanted = new Set(ids);
  for (const table of SEALED_TABLES) {
    const kind = table.batch.replace(/_reseal_batch$/, "");
    for (const [id, tally] of await tallyOf(pool, table, keys, wanted)) {
      if (tally.closed === 0) continue;
      closed.set(id, [...(closed.get(id) ?? []), `${kind} ${tally.closed} of ${tally.all}`]);
    }
  }
  return closed;
}
