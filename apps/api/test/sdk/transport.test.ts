import { describe, expect, it } from "vitest";
import { python, run } from "./python.js";

describe("the Python client's own tests", () => {
  it("pass", async () => {
    const ran = await run(python(), ["-m", "unittest", "discover", "-s", "apps/api/test/sdk"]);
    expect(ran.exit, ran.stderr).toBe(0);
    // A run that found no test also ends well.
    expect(ran.stderr).toMatch(/^Ran [1-9]\d* tests/m);
    expect(ran.stderr).not.toContain("skipped");
  }, 300_000);
});
