import type { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { withScope } from "./with-scope.js";

// A pool that counts the connections asked of it: a refused target must never reach the database.
function countingPool() {
  const state = { connects: 0 };
  const pool = {
    connect: () => {
      state.connects += 1;
      return Promise.reject(new Error("the database must not be reached"));
    },
  } as unknown as Pool;
  return { pool, state };
}

describe("withScope", () => {
  it.each([
    ["a name that is not a UUID", "not-a-uuid"],
    ["an upper-case UUID", "0190A3B4-C5D6-7E8F-9A0B-1C2D3E4F5A6B"],
    ["an empty target", ""],
  ])("answers not found with no database call for %s", async (_title, target) => {
    const { pool, state } = countingPool();
    const answer = await withScope(
      pool,
      "0190a3b4-c5d6-7e8f-9a0b-1c2d3e4f5a6b",
      { target, write: false },
      async () => 1,
    );
    expect(answer).toEqual({ ok: false, denial: "not_found" });
    expect(state.connects).toBe(0);
  });
});
