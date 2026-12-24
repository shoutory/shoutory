#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// The jobs that run several checks and hand on the result of each step (`toJSON(steps)`).
export const JOINED = ["static", "tests", "security"];

const stepsOf = (checks) => {
  try {
    return Object.entries(JSON.parse(checks));
  } catch {
    return [];
  }
};

function placeholderProblem(name, outputs, listed) {
  return outputs?.placeholder === "true" && !listed.includes(name)
    ? [`${name}: reported a placeholder but is not in the placeholder list`]
    : [];
}

function stepProblems(job, checks, listed) {
  return checks.flatMap(([step, { outcome, outputs }]) =>
    outcome === "success" ? placeholderProblem(step, outputs, listed) : [`${job}/${step}: ${outcome}`],
  );
}

function jobProblems(job, { result, outputs }, listed) {
  const failed = result === "success" ? [] : [`${job}: ${result}`];
  if (!JOINED.includes(job) && outputs?.checks === undefined) {
    return failed.length > 0 ? failed : placeholderProblem(job, outputs, listed);
  }
  const checks = stepsOf(outputs?.checks);
  // A job that says it passed but lists no step result proves nothing.
  const empty = result === "success" && checks.length === 0 ? [`${job}: no step results`] : [];
  return [...failed, ...empty, ...stepProblems(job, checks, listed)];
}

// An early run, asked for by hand, leaves out the browser jobs. Its aggregate has another name than the required
// status, and only those jobs may be missing from it.
const LEFT_OUT_EARLY = ["e2e"];

export function judge(needs, listed, { early = false } = {}) {
  const read = Object.entries(needs).filter(
    ([job, found]) => !(early && LEFT_OUT_EARLY.includes(job) && found.result === "skipped"),
  );
  const none = read.length === 0 ? ["no job result was given"] : [];
  return [...none, ...read.flatMap(([job, found]) => jobProblems(job, found, listed))];
}

const passed = (early) =>
  early
    ? "early run, not the gate: the browser jobs were left out, the other checks passed"
    : "every check passed";

if (import.meta.main) {
  const file = join(root, ".github/ci-placeholders.json");
  const listed = JSON.parse(readFileSync(file, "utf8")).map((entry) => entry.name);
  const early = process.env.EARLY_RUN === "true";
  const problems = judge(JSON.parse(process.env.NEEDS), listed, { early });
  for (const problem of problems) console.error(`FAIL ${problem}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = problems.length === 0 ? [passed(early)] : problems.map((one) => `- ${one}`);
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
  }
  process.exit(problems.length === 0 ? 0 : 1);
}
