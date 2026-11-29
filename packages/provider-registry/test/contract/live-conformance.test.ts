import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { discordConformance } from "@shoutory/provider-discord/conformance";
import { mastodonConformance } from "@shoutory/provider-mastodon/conformance";
import { telegramConformance } from "@shoutory/provider-telegram/conformance";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const script = join(root, "scripts/live-conformance.mjs");
const scratch: string[] = [];

// The script loads the built packages. A checkout that has not been built (the typecheck step builds them) gets the
// two projects it needs built here, with the compiler of the repository.
beforeAll(() => {
  if (existsSync(join(root, "packages/provider-sdk/dist/conformance/plan.js"))) return;
  const tsc = join(root, "node_modules/typescript/bin/tsc");
  const built = spawnSync(process.execPath, [tsc, "-b", "packages/provider-registry", "packages/testkit"], {
    cwd: root,
    encoding: "utf8",
  });
  expect(built.status, built.stdout + built.stderr).toBe(0);
}, 300_000);

afterEach(() => {
  for (const folder of scratch.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function run(args: string[]) {
  return spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout: 60_000 });
}

describe("what a live run says it verifies and takes as given", () => {
  it.each([
    ["mastodon", mastodonConformance.facts.verifies, /visibility/],
    ["telegram", telegramConformance.facts.verifies, /getChat.*no public username/],
    ["discord", discordConformance.facts.takesAsGiven, /private/],
  ])("%s", (_name, lines, pattern) => {
    expect(lines.some((line) => pattern.test(line))).toBe(true);
  });
});

// The script loads the built packages, which the typecheck step builds first.
describe("the live script", () => {
  it("plans a simulator run for a private write and writes the recording", () => {
    const folder = mkdtempSync(join(tmpdir(), "live-conformance-"));
    scratch.push(folder);
    const out = join(folder, "recording.json");
    const result = run(["mastodon", "--mode", "simulator", "--out", out]);
    expect(result.stdout).toContain("provider mastodon, simulator, private");
    expect(result.stdout).toContain("verifies: every write sends the visibility parameter as private");
    expect(existsSync(out)).toBe(true);
  });

  it("refuses a live run that has no written yes, before it reads any credential", () => {
    const result = run(["mastodon", "--mode", "live"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("a live run needs the first written yes argument");
  });
});
