import type { StorageDriver } from "@shoutory/core/storage";

// Outside the folders a replay lists, so it is never read as an entry.
const TRIAL_KEY = "ledger-trial/write.json";

/** Throws when the ledger cannot be written, so that nothing is removed whose removal could not be recorded. */
export async function tryLedger(ledger: StorageDriver): Promise<void> {
  const body = new Blob(["{}"]).stream() as ReadableStream<Uint8Array>;
  await ledger.put(TRIAL_KEY, body, 2);
}
