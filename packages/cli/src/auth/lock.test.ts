import { readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { removeDirectory, temporaryDirectory } from "../../test/support/fakes.js";
import { withFileLock } from "./lock.js";

vi.mock("node:fs/promises", { spy: true });

const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");

const NOW = 1_000_000;
// Short, so a wait that runs to its limit is a few reads of the file and not hundreds.
const STALE_MS = 1_000;

let directory = "";
let lock = "";

beforeEach(async () => {
  directory = await temporaryDirectory();
  lock = join(directory, "file.lock");
});
afterEach(async () => {
  vi.mocked(rm).mockReset();
  vi.mocked(rename).mockReset();
  await removeDirectory(directory);
});

const holding = (owner: string, takenAt: number) => JSON.stringify({ owner, takenAt });

/** A clock that stands still, so only the number of waits can end a wait. */
function frozen(onWait: () => Promise<void> = () => Promise.resolve()) {
  const seen = { waits: 0 };
  const clock = {
    now: () => NOW,
    sleep: async () => {
      seen.waits += 1;
      if (seen.waits > 2000) throw new Error("the wait never ends");
      await onWait();
    },
  };
  return { clock, seen };
}

const take = (clock: ReturnType<typeof frozen>["clock"]) =>
  withFileLock(lock, clock, STALE_MS, async () => "ran");

describe("a lock another command left", () => {
  it.each([
    ["dated long ago", holding("dead", 0)],
    ["dated far ahead, by a clock set back since", holding("dead", NOW + 3_600_000)],
  ])("is taken over at once when it is %s", async (_name, content) => {
    await writeFile(lock, content);
    const { clock, seen } = frozen();
    await expect(take(clock)).resolves.toBe("ran");
    expect(seen.waits).toBe(0);
  });

  it.each([
    ["an old empty file is taken over at once", NOW - 600_000, true],
    ["an empty file just made is waited for", NOW, false],
  ])("goes by the file's own time: %s", async (_name, written, taken) => {
    await writeFile(lock, "");
    await utimes(lock, new Date(written), new Date(written));
    const { clock } = frozen();
    if (taken) await expect(take(clock)).resolves.toBe("ran");
    else await expect(take(clock)).rejects.toThrow(/another command holds/);
  });

  it("is given up on after a number of waits, even when the clock does not move", async () => {
    await writeFile(lock, holding("alive", NOW));
    const { clock, seen } = frozen();
    await expect(take(clock)).rejects.toThrow(/another command holds/);
    expect(seen.waits).toBe((4 * STALE_MS) / 250);
  });
});

describe("two waiters that find the same takeover guard stale", () => {
  it("leave in place the guard one of them has just made", async () => {
    const guard = `${lock}.takeover`;
    await writeFile(lock, holding("dead", 0));
    await writeFile(guard, holding("dead", 0));
    let swapped = false;
    // Another waiter replaces the stale guard between this one's judgement and its removal.
    const swap = async (path: unknown) => {
      if (swapped || path !== guard) return;
      swapped = true;
      await writeFile(guard, holding("fresh", NOW));
    };
    vi.mocked(rm).mockImplementation(async (path, options) => {
      await swap(path);
      await real.rm(path, options);
    });
    vi.mocked(rename).mockImplementation(async (from, to) => {
      await swap(from);
      await real.rename(from, to);
    });
    let found = "";
    const { clock } = frozen(async () => {
      found ||= await readFile(guard, "utf8").catch(() => "gone");
    });
    await expect(take(clock)).rejects.toThrow(/another command holds/);
    expect(found).toBe(holding("fresh", NOW));
  });
});
