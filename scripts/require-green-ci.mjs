#!/usr/bin/env node
// Lets a release or a nightly image go on only from a commit whose `ci` check run is green. `--wait` waits for a run
// that has not ended yet and fails when the answer is no; without it the answer goes to the job output `green`.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const WAIT_LIMIT_MS = 60 * 60_000;
const POLL_MS = 30_000;

// `ci` becomes a check run only once the jobs it needs have ended, so none yet means the run is still going. A run of
// another app can carry the same name and proves nothing.
function verdict(runs) {
  const ours = runs.filter((run) => run.name === "ci" && run.app?.slug === "github-actions");
  const ended = ours.filter((run) => run.status === "completed");
  if (ended.some((run) => run.conclusion !== "success")) return "red";
  return ended.length > 0 ? "green" : "pending";
}

export async function requireGreen({ repository, sha, wait, api, now, sleep, log }) {
  const path = `repos/${repository}/commits/${sha}/check-runs?check_name=ci&per_page=100`;
  const deadline = now() + (wait ? WAIT_LIMIT_MS : 0);
  // A waiting guard reads for an hour, so one refused or lost request is no answer yet; the next read may give one.
  const read = () => {
    try {
      return api(path).check_runs;
    } catch (error) {
      if (!wait) throw error;
      log(`could not read the check runs: ${error.message}`);
      return [];
    }
  };
  for (;;) {
    const found = verdict(read());
    if (found !== "pending" || now() >= deadline) {
      log(`ci on ${sha}: ${found === "pending" ? "no finished run" : found}`);
      return found === "green";
    }
    await sleep(POLL_MS);
  }
}

// How the step ends: only a guard that waited fails on a no; the other one leaves a notice and its job output.
export function conclude(green, wait) {
  const notice =
    green || wait ? null : "::notice::no green ci run on this commit, so nothing is built from it";
  return { code: green || !wait ? 0 : 1, output: `green=${green}`, notice };
}

if (import.meta.main) {
  const wait = process.argv.includes("--wait");
  const green = await requireGreen({
    repository: process.env.GITHUB_REPOSITORY,
    sha: process.env.GITHUB_SHA,
    wait,
    api: (path) => JSON.parse(execFileSync("gh", ["api", path], { encoding: "utf8", timeout: 60_000 })),
    now: Date.now,
    sleep: delay,
    log: console.log,
  });
  const { code, output, notice } = conclude(green, wait);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${output}\n`);
  if (notice) console.log(notice);
  process.exit(code);
}
