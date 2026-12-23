import { beforeEach, describe, expect, it, vi } from "vitest";
import { createLogger } from "../logging/logger.js";
import { untilReached } from "./until-reached.js";

const waits: number[] = [];
// A wait that can be ended lasts until its signal ends it; any other is over at once.
vi.mock("node:timers/promises", () => ({
  setTimeout: (ms: number, _value: unknown, options: { signal?: AbortSignal }) => {
    waits.push(ms);
    return new Promise<void>((resolve, reject) => {
      if (options.signal === undefined) resolve();
      else options.signal.addEventListener("abort", () => reject(new Error("the wait was ended")));
    });
  },
}));

const logger = createLogger({ secrets: [], stream: { write: () => undefined } });
const away = Object.assign(new Error("connect refused"), { code: "ECONNREFUSED" });

beforeEach(() => {
  waits.length = 0;
});

describe("a write tried again while the database is away", () => {
  it("is never left longer than 5 seconds between tries", async () => {
    const done = await untilReached({ logger, ids: {} }, async () => {
      if (waits.length < 7) throw away;
      return "saved";
    });

    expect(done).toBe("saved");
    expect(Math.max(...waits)).toBe(5_000);
  });

  it("gives up with the database's failure once the time it was given is over", async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    let tries = 0;
    const ended = await untilReached({ logger, ids: {}, forMs: 10 * 60_000 }, async () => {
      tries += 1;
      if (tries > 3) return "saved";
      clock.mockReturnValue(start + tries * 6 * 60_000);
      throw away;
    }).catch((error: unknown) => error);

    clock.mockRestore();
    expect([ended, tries]).toEqual([away, 2]);
  });

  it("logs what names the work when the write fails for any other reason", async () => {
    const lines: string[] = [];
    const heard = createLogger({ secrets: [], stream: { write: (line) => void lines.push(line) } });
    const broken = new Error("a constraint refused the row");
    const ended = await untilReached({ logger: heard, ids: { externalId: "post-77" } }, async () => {
      throw broken;
    }).catch((error: unknown) => error);

    expect(ended).toBe(broken);
    expect(lines.join("")).toContain("post-77");
  });

  it("ends with the database's failure when the process closes during a wait", async () => {
    const closing = new AbortController();
    const ended = untilReached({ logger, ids: {}, closing: closing.signal }, async () => {
      throw away;
    }).catch((error: unknown) => error);

    await vi.waitFor(() => expect(waits).toHaveLength(1));
    closing.abort();

    expect(await ended).toBe(away);
  });
});
