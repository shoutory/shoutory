// Compares two documents of the public API and fails on a change that breaks a client, unless the accepted list holds
// it with its reason. With no documents named, the last release is the base and this checkout the revision.
//   node scripts/api-compat.mjs [base.json revision.json] [--accepted file]
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const IMAGE = "tufin/oasdiff@sha256:7e3e566705f9076de86bd02928d24bedeafd09194aece0ff36a9e29385bbe456";
const DOCUMENT = "apps/api/openapi/v1.json";
const ACCEPTED = "apps/api/openapi/accepted-breaks.txt";
const root = fileURLToPath(new URL("..", import.meta.url));

function outputOf(command, args) {
  const run = spawnSync(command, args, { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  if (run.status !== 0) throw new Error(`${command} ${args[0]} failed: ${run.stderr ?? run.error?.message}`);
  return run.stdout;
}

function released() {
  const tag = outputOf("git", ["describe", "--tags", "--match", "v*", "--abbrev=0"]).trim();
  return outputOf("git", ["show", `${tag}:${DOCUMENT}`]);
}

/** The breaking changes, one line each: the method, the path and what the tool says of it. */
function breaksOf(base, revision) {
  const folder = mkdtempSync(join(tmpdir(), "api-compat-run-"));
  try {
    writeFileSync(join(folder, "base.json"), base);
    writeFileSync(join(folder, "revision.json"), revision);
    // The image does not run as the user who made the folder.
    chmodSync(folder, 0o755);
    const found = outputOf("docker", [
      ...["run", "--rm", "--cpus", "2", "--network", "none"],
      ...["--mount", `type=bind,source=${folder},target=/data,readonly`, IMAGE],
      ...["breaking", "/data/base.json", "/data/revision.json", "--format", "json"],
      "--allow-external-refs=false",
    ]);
    const lines = JSON.parse(found).map((one) =>
      [one.operation, one.path, one.text].filter(Boolean).join(" "),
    );
    return new Set(lines);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** Each accepted line is the change, then ` # ` and why it is accepted. */
function acceptedOf(path) {
  const lines = path === undefined ? [] : readFileSync(path, "utf8").split(/\r?\n/);
  return lines
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => {
      const [change, ...reason] = line.split(" # ");
      if (reason.length === 0) throw new Error(`an accepted line gives no reason: ${line}`);
      return change.trim();
    });
}

function main(argv) {
  const options = { accepted: { type: "string" } };
  const { values, positionals } = parseArgs({ args: argv, options, allowPositionals: true });
  const named = positionals.length === 2;
  if (!named && positionals.length !== 0) throw new Error("name both documents, or neither");
  const [base, revision] = named
    ? positionals.map((path) => readFileSync(path, "utf8"))
    : [released(), readFileSync(join(root, DOCUMENT), "utf8")];
  const found = breaksOf(base, revision);
  const accepted = acceptedOf(values.accepted ?? (named ? undefined : join(root, ACCEPTED)));
  const unlisted = [...found].filter((change) => !accepted.includes(change));
  const stale = accepted.filter((change) => !found.has(change));
  for (const change of unlisted) process.stdout.write(`breaks a client: ${change}\n`);
  for (const change of stale) process.stdout.write(`this accepted line matches no change: ${change}\n`);
  return unlisted.length + stale.length === 0 ? 0 : 1;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 2;
}
