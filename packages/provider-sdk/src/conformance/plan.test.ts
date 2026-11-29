import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { type ProviderFacts, planRun } from "./plan.js";

const PRIVATE_CAPABLE: ProviderFacts = {
  id: "fixture-private",
  privateMode: true,
  verifies: ["the visibility parameter of the write is private"],
  takesAsGiven: ["the channel is private"],
};
const PUBLIC_ONLY: ProviderFacts = { ...PRIVATE_CAPABLE, id: "fixture-public", privateMode: false };

describe("the planner, without network", () => {
  it.each([
    ["no argument at all", {}],
    ["an empty first argument", { writtenYes: "  " }],
    ["only the second argument", { publicYes: "second-yes-1" }],
  ])("refuses any live mode with %s", (_name, given) => {
    expect(() => planRun({ facts: PRIVATE_CAPABLE, mode: "live", ...given })).toThrow(/written yes/);
  });

  it("refuses a public write without the second argument", () => {
    expect(() =>
      planRun({ facts: PRIVATE_CAPABLE, mode: "live", writtenYes: "first-yes-1", visibility: "public" }),
    ).toThrow(/public/);
  });

  it("refuses a provider with no private mode without the second argument", () => {
    expect(() => planRun({ facts: PUBLIC_ONLY, mode: "live", writtenYes: "first-yes-1" })).toThrow(/public/);
  });

  it("plans a private write with the first argument alone, and a public one with both", () => {
    const priv = planRun({ facts: PRIVATE_CAPABLE, mode: "live", writtenYes: "first-yes-1" });
    expect(priv.visibility).toBe("private");
    const pub = planRun({
      facts: PUBLIC_ONLY,
      mode: "live",
      writtenYes: "first-yes-1",
      publicYes: "second-yes-1",
    });
    expect(pub.visibility).toBe("public");
  });

  it("reads no mode, argument or yes from an environment variable", () => {
    const names = ["SHOUTORY_WRITTEN_YES", "WRITTEN_YES", "LIVE_YES", "PUBLIC_YES", "SHOUTORY_MODE"];
    for (const name of names) vi.stubEnv(name, "first-yes-1");
    try {
      expect(() => planRun({ facts: PRIVATE_CAPABLE, mode: "live" })).toThrow(/written yes/);
    } finally {
      vi.unstubAllEnvs();
    }
    const here = dirname(fileURLToPath(import.meta.url));
    const sources = [join(here, "plan.ts"), join(here, "../../../../scripts/live-conformance.mjs")];
    for (const file of sources) {
      const text = readFileSync(file, "utf8");
      expect(text, `${file} reads the environment`).not.toMatch(/process\.env|import\.meta\.env/);
    }
  });

  it("needs no argument in simulator mode", () => {
    expect(planRun({ facts: PUBLIC_ONLY, mode: "simulator" }).steps.length).toBeGreaterThan(0);
  });

  it("makes every delete step wait for an explicit seen", () => {
    const { steps } = planRun({ facts: PRIVATE_CAPABLE, mode: "live", writtenYes: "first-yes-1" });
    const deletes = steps.filter((step) => step.action === "delete");
    expect(deletes.length).toBeGreaterThan(0);
    expect(deletes.every((step) => step.awaits === "seen")).toBe(true);
  });

  it("states what it verifies and what it takes as the stated argument", () => {
    const plan = planRun({ facts: PRIVATE_CAPABLE, mode: "live", writtenYes: "first-yes-1" });
    expect(plan.verifies).toEqual(PRIVATE_CAPABLE.verifies);
    expect(plan.takesAsGiven).toEqual(PRIVATE_CAPABLE.takesAsGiven);
  });
});
