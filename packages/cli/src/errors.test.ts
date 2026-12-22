import { describe, expect, it } from "vitest";
import { exitForStatus } from "./errors.js";

describe("the exit code for a server's answer", () => {
  it.each([
    [401, 3],
    [403, 4],
    [404, 5],
    [400, 6],
    [409, 6],
    [412, 6],
    [422, 6],
    [429, 7],
    [500, 1],
  ])("of status %i is %i", (status, exit) => {
    expect(exitForStatus(status)).toBe(exit);
  });
});
