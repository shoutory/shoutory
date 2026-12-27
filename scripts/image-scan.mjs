// Holds a built image to its known vulnerabilities: `node scripts/image-scan.mjs <image>`. The scanner reads the image's
// package records and the Node packages inside it; what was copied in as a bare binary (Node itself, ffmpeg) has no
// record and is not seen. https://github.com/google/osv-scanner/blob/v2.7.1/docs/scan-image.md
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { IMAGES } from "./verify.mjs";

const FAILS_AT = 7;
const EXCEPTIONS = resolve(fileURLToPath(import.meta.url), "../../docker/image-exceptions.json");
const DAY = /^\d{4}-\d{2}-\d{2}$/;
// The scanner ends 0 with nothing found and 1 with findings; anything else says it did not read the image.
const READ = [0, 1];

const complete = (one) => Boolean(one.id && one.reason && DAY.test(one.until ?? ""));

function exceptionProblems(exceptions, today) {
  return exceptions.flatMap((one) => {
    if (!complete(one)) return [`an exception needs an id, a reason and an end date: ${JSON.stringify(one)}`];
    return one.until < today ? [`the exception for ${one.id} ended ${one.until}`] : [];
  });
}

// A vulnerability in no group has no score to judge it by.
function groupsOf({ groups = [], vulnerabilities = [] }) {
  const grouped = new Set(groups.flatMap((group) => group.ids));
  const loose = vulnerabilities.filter(({ id }) => !grouped.has(id));
  return [...groups, ...loose.map(({ id }) => ({ ids: [id], max_severity: "" }))];
}

function verdictOf(group) {
  const score = Number.parseFloat(group.max_severity);
  if (Number.isNaN(score)) return "has no score";
  return score >= FAILS_AT ? `scores ${group.max_severity}` : null;
}

// Debian's "unimportant" says the problem does not affect the binary package, so such a finding is not held against the
// image. https://security-team.debian.org/security_tracker.html#severity-levels The scanner keeps the mark beside each
// group, by advisory id (internal/grouper/build.go and pkg/models/results.go of the pinned version); it sets it for
// Ubuntu too, which is not taken here.
const unimportant = ({ package: held }, { ids, experimental_analysis: marks = {} }) =>
  held.ecosystem?.startsWith("Debian") === true &&
  ids.every((id) => id.startsWith("DEBIAN-") && marks[id]?.unimportant === true);

const packagesOf = (report) => report.results.flatMap((result) => result.packages ?? []);

const findingsOf = (report) =>
  packagesOf(report).flatMap((entry) => groupsOf(entry).map((group) => ({ entry, group })));

const namesOf = ({ ids, aliases = [] }) => [...ids, ...aliases];

const skippedOf = (report) => {
  const skipped = findingsOf(report).filter(({ entry, group }) => unimportant(entry, group));
  return [...new Set(skipped.map(({ group }) => group.ids[0]))];
};

const holds = (one, today) => complete(one) && one.until >= today;

/** Why the image fails, one line each; an empty list is a pass. `today` is a date as YYYY-MM-DD. */
export function judge(report, exceptions, today) {
  const held = new Set(exceptions.filter((one) => holds(one, today)).map((one) => one.id));
  // The packages of one source carry one finding: one line names them all.
  const failing = new Map();
  for (const { entry, group } of findingsOf(report)) {
    const verdict = unimportant(entry, group) ? null : verdictOf(group);
    if (!verdict || namesOf(group).some((id) => held.has(id))) continue;
    const why = `${group.ids[0]} ${verdict}`;
    const { name, version } = entry.package;
    failing.set(why, [...(failing.get(why) ?? []), `${name} ${version}`]);
  }
  const findings = [...failing].map(([why, packages]) => `${packages.join(", ")}: ${why}`);
  return [...exceptionProblems(exceptions, today), ...findings];
}

// An exception that holds nothing is only said, so that it can be taken out; it fails once its date has passed.
function unneeded(report, exceptions, today) {
  const found = new Set(findingsOf(report).flatMap(({ group }) => namesOf(group)));
  return exceptions.filter((one) => holds(one, today) && !found.has(one.id)).map((one) => one.id);
}

function readReport({ status, stdout, stderr = "" }) {
  const unread = (why) => new Error(`the image cannot be read: ${why} ${stderr.slice(-2000)}`);
  if (!READ.includes(status)) throw unread(`the scanner ended ${status}`);
  let report;
  try {
    report = JSON.parse(stdout);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw unread("its answer is not JSON");
  }
  if (!Array.isArray(report.results)) throw unread("its answer holds no results");
  return report;
}

const docker = (args) => spawnSync("docker", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });

const print = (line) => process.stdout.write(`${line}\n`);

export function scanImage(image, { run = docker, today, exceptions, say = print }) {
  const folder = mkdtempSync(join(tmpdir(), "image-scan-"));
  try {
    const saved = run(["image", "save", "-o", join(folder, "image.tar"), image]);
    if (saved.status !== 0) throw new Error(`the image cannot be read: docker save ${saved.stderr}`);
    const mount = `type=bind,source=${folder},target=/scan,readonly`;
    const scan = ["scan", "image", "--archive", "--format", "json", "/scan/image.tar"];
    const report = readReport(run(["run", "--rm", "--mount", mount, IMAGES["osv-scanner"], ...scan]));
    const skipped = skippedOf(report);
    say(
      `image-scan: skipped ${skipped.length} that Debian marks unimportant: ${skipped.join(", ") || "none"}`,
    );
    for (const id of unneeded(report, exceptions, today)) {
      say(`image-scan: the exception for ${id} is no longer needed`);
    }
    return judge(report, exceptions, today);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

export const readExceptions = () => JSON.parse(readFileSync(EXCEPTIONS, "utf8"));
export const todayUtc = () => new Date().toISOString().slice(0, 10);

if (import.meta.main) {
  const image = process.argv[2];
  if (!image) throw new Error("usage: image-scan.mjs <image>");
  const failures = scanImage(image, { today: todayUtc(), exceptions: readExceptions() });
  for (const failure of failures) process.stderr.write(`${failure}\n`);
  process.stdout.write(`image-scan: ${failures.length === 0 ? "pass" : `FAIL, ${failures.length}`}\n`);
  process.exitCode = failures.length === 0 ? 0 : 1;
}
