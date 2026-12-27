import type { AppPool } from "@shoutory/db/pool";
import { describe, expect, it, vi } from "vitest";
import type { Logger } from "../../logging/logger.js";
import type { Throttle } from "../throttle.js";
import { cimdOptions } from "./cimd.js";

const make = () => {
  const tryTake = vi.fn(async () => true);
  const options = cimdOptions({
    fetch: vi.fn(),
    throttle: { tryTake } as unknown as Throttle,
    pool: {} as AppPool,
    audit: { registered: vi.fn(), refused: vi.fn(), paced: vi.fn() },
    logger: {} as Logger,
  });
  const gate = options.isMetadataDocumentUrlAllowed as (url: string) => Promise<boolean>;
  return { gate, tryTake };
};

describe("the document fetch gate", () => {
  it("fails at once with no caller, and spends no bucket for an address nobody gave", async () => {
    const { gate, tryTake } = make();
    await expect(gate("https://client.example.test/c.json")).rejects.toThrow(/caller/);
    expect(tryTake).not.toHaveBeenCalled();
  });
});
