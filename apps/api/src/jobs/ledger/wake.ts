import type { TenantTx } from "@shoutory/db/context";
import type { PgBoss } from "pg-boss";

export interface WakeUp {
  readonly queue: string;
  /** When the operation becomes claimable; null when it is claimable now. */
  readonly wake_at: Date | null;
}

const bossDb = (tx: TenantTx) => ({
  executeSql: (text: string, values?: unknown[]) => tx.query(text, values),
});

// Sent inside the transaction of `tx`: a rollback leaves no job, and a commit never leaves an operation without its
// job. An operation claimable now is woken at once. One claimable later is woken by a job deferred to the end of its
// due second: the database gives the due instant, and the start is absolute so that the length of this transaction
// cannot move it. The key is the due second, so operations due in one second share one job that starts after all of
// them are due, and operations due in different seconds never share one.
export async function wake(tx: TenantTx, boss: Pick<PgBoss, "send">, rows: readonly WakeUp[]): Promise<void> {
  const db = bossDb(tx);
  for (const queue of new Set(rows.filter((row) => row.wake_at === null).map((row) => row.queue)))
    await boss.send(queue, {}, { db, singletonKey: queue, retryLimit: 0 });
  const deferred = new Map<string, { queue: string; second: number }>();
  for (const { queue, wake_at } of rows) {
    if (wake_at === null) continue;
    const second = Math.floor(wake_at.getTime() / 1000);
    deferred.set(`due:${queue}:${second}`, { queue, second });
  }
  // In key order, so two transactions committing together never take the unique index of the keys in opposite orders.
  const inOrder = [...deferred].sort(([a], [b]) => (a < b ? -1 : 1));
  for (const [singletonKey, { queue, second }] of inOrder) {
    const startAfter = new Date((second + 1) * 1000).toISOString();
    await boss.send(queue, {}, { db, singletonKey, startAfter, retryLimit: 0 });
  }
}
