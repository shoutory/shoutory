import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { run } from "./python.js";

describe("the Python client's types", () => {
  it("pass pyright strict, the program of the flow test included", async () => {
    const pyright = createRequire(import.meta.url).resolve("pyright/index.js");
    const ran = await run(process.execPath, [pyright, "-p", "packages/sdk-python"]);
    expect(ran.exit, `${ran.stdout}${ran.stderr}`).toBe(0);
  }, 300_000);
});
