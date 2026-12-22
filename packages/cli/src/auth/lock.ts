import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { CliError, EXIT } from "../errors.js";

const WAIT_MS = 250;

export interface LockClock {
  readonly now: () => number;
  readonly sleep: (milliseconds: number) => Promise<void>;
}

const holder = z.object({ owner: z.string(), takenAt: z.number() });
type Holder = z.infer<typeof holder>;

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code;
// Windows answers EPERM while a file that was just removed is still closing.
const closing = (error: unknown) => codeOf(error) === "EPERM";

/** Who holds the file; nothing while it is gone or still being written. */
async function holderOf(path: string): Promise<Holder | undefined> {
  try {
    return holder.parse(JSON.parse(await readFile(path, "utf8")));
  } catch (error) {
    const gone = codeOf(error) === "ENOENT" || closing(error);
    if (gone || error instanceof SyntaxError || error instanceof z.ZodError) return undefined;
    throw error;
  }
}

async function create(path: string, owner: string, takenAt: number): Promise<boolean> {
  try {
    await writeFile(path, JSON.stringify({ owner, takenAt }), { flag: "wx", mode: 0o600 });
    return true;
  } catch (error) {
    if (codeOf(error) === "EEXIST" || closing(error)) return false;
    throw error;
  }
}

interface Waiter {
  readonly path: string;
  readonly owner: string;
  readonly clock: LockClock;
  readonly staleAfterMs: number;
}

/** When the file was taken: what it says, or for one a crash left empty the time the file system wrote. */
async function takenAt(path: string): Promise<number | undefined> {
  const held = await holderOf(path);
  if (held !== undefined) return held.takenAt;
  try {
    return (await stat(path)).mtimeMs;
  } catch (error) {
    if (codeOf(error) === "ENOENT" || closing(error)) return undefined;
    throw error;
  }
}

/** Too old to have a holder, or dated that far ahead by a clock that was set back since. */
async function isStale({ clock, staleAfterMs }: Waiter, path: string): Promise<boolean> {
  const at = await takenAt(path);
  return at !== undefined && Math.abs(clock.now() - at) > staleAfterMs;
}

/**
 * Takes away a guard a crash left. It is renamed first and read again, so a guard another waiter has just made is put
 * back and not lost.
 */
async function clearGuard(waiter: Waiter, guard: string): Promise<void> {
  const claimed = `${guard}.${waiter.owner}`;
  try {
    await rename(guard, claimed);
  } catch (error) {
    if (codeOf(error) === "ENOENT" || closing(error)) return;
    throw error;
  }
  if (!(await isStale(waiter, claimed))) {
    const fresh = await holderOf(claimed);
    if (fresh !== undefined) await create(guard, fresh.owner, fresh.takenAt);
  }
  await rm(claimed, { force: true });
}

/**
 * Removes a lock nobody will release. Only one waiter at a time may remove, and it reads the lock again first, so a
 * lock another waiter has just taken is never removed.
 */
async function removeStale(waiter: Waiter): Promise<boolean> {
  const { path, owner, clock } = waiter;
  if (!(await isStale(waiter, path))) return false;
  const guard = `${path}.takeover`;
  if (!(await create(guard, owner, clock.now()))) {
    if (await isStale(waiter, guard)) await clearGuard(waiter, guard);
    return false;
  }
  try {
    const still = await isStale(waiter, path);
    if (still) await rm(path, { force: true });
    return still;
  } finally {
    await rm(guard, { force: true });
  }
}

async function acquire(waiter: Waiter): Promise<void> {
  const { path, owner, clock, staleAfterMs } = waiter;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  // Waits are counted, not timed: a clock set back would otherwise make the limit unreachable.
  let left = Math.ceil((4 * staleAfterMs) / WAIT_MS);
  while (!(await create(path, owner, clock.now()))) {
    if (await removeStale(waiter)) continue;
    if (left === 0) throw new CliError(EXIT.other, `another command holds ${path}`);
    left -= 1;
    await clock.sleep(WAIT_MS);
  }
}

/** Whether the lock is still this process's own: a holder that stalled may have lost it. */
export type Held = () => Promise<boolean>;

/** Runs the work while this process alone holds the file. */
export async function withFileLock<T>(
  path: string,
  clock: LockClock,
  staleAfterMs: number,
  work: (held: Held) => Promise<T>,
): Promise<T> {
  const owner = randomUUID();
  await acquire({ path, owner, clock, staleAfterMs });
  const held = async () => (await holderOf(path))?.owner === owner;
  try {
    return await work(held);
  } finally {
    // A holder that was too slow has lost the lock, and leaves the new owner's alone.
    if (await held()) await rm(path, { force: true });
  }
}
