// A receipt says that a check passed on one committed tree. The lines are appended to `.artifacts/receipts.jsonl`, one
// JSON object each: {"kind":"quick"|"test","tree":<HEAD^{tree}>,"file":<test file>|null,"ok":true|false}. The last line
// for a tree and file counts. A run writes `false` before it starts and its result when it ends, so a run that is killed
// leaves no earlier green one standing. Ignored files are not watched.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const RECEIPTS = ".artifacts/receipts.jsonl";
const REPORT = ".artifacts/vitest-files.json";

function treeState(cwd) {
  const git = (...args) => spawnSync("git", args, { cwd, encoding: "utf8" });
  // `--untracked-files=all` holds whatever the user's `status.showUntrackedFiles` says.
  const status = git("status", "--porcelain", "--untracked-files=all");
  const tree = git("rev-parse", "HEAD^{tree}");
  if (status.status !== 0 || tree.status !== 0) return { clean: false };
  return { clean: status.stdout === "", tree: tree.stdout.trim() };
}

function append(cwd, receipt) {
  mkdirSync(join(cwd, ".artifacts"), { recursive: true });
  appendFileSync(join(cwd, RECEIPTS), `${JSON.stringify(receipt)}\n`);
}

// A line cut short by a crash, or otherwise no JSON, is no receipt.
function parsed(line) {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

export function greenFor(cwd, tree, file) {
  if (!existsSync(join(cwd, RECEIPTS))) return false;
  let green = false;
  for (const line of readFileSync(join(cwd, RECEIPTS), "utf8").split("\n")) {
    const receipt = parsed(line);
    if (receipt?.tree === tree && receipt.file === file) green = receipt.ok === true;
  }
  return green;
}

/**
 * Runs `run(tree)` between a red line and a result line for each of `files` (`null` for the quick check). `run` answers
 * a function that says whether a file passed. A tree with uncommitted or untracked files gets no line.
 */
export function withReceipts({ cwd, kind, files, log = console.log }, run) {
  const start = treeState(cwd);
  if (!start.clean) {
    log("== no receipt: the tree has uncommitted or untracked files");
    return run(undefined);
  }
  const write = (file, ok) => append(cwd, { kind, tree: start.tree, file, ok });
  for (const file of files) write(file, false);
  const passed = run(start.tree);
  const end = treeState(cwd);
  const same = end.clean && end.tree === start.tree;
  if (!same) log("== no green receipt: the tree changed during the run");
  for (const file of files) write(file, same && passed(file));
  return passed;
}

const TEST_FILE = /\.test\.(mjs|tsx?)$/;

/** The arguments of `--files` as repository paths. A filter would run part of a file, so only paths are taken. */
export function namedFiles(args, cwd) {
  if (args.length === 0) throw new Error("--files names no file");
  const files = args.map((arg) => {
    if (arg.startsWith("-")) throw new Error(`--files takes only paths, not ${arg}`);
    const path = resolve(cwd, arg.replaceAll("\\", "/"));
    if (!existsSync(path) || !statSync(path).isFile()) throw new Error(`no such file: ${arg}`);
    // Windows finds a file under any letter case; the receipt names it as its folder does.
    const file = relative(realpathSync.native(cwd), realpathSync.native(path)).replaceAll("\\", "/");
    if (!TEST_FILE.test(file)) throw new Error(`not a test file this command runs: ${arg}`);
    return file;
  });
  return [...new Set(files)];
}

/**
 * What a TAP run of node:test printed, summed over its files. A skipped or todo suite is in none of the summary counts,
 * so the `ok` lines that carry the mark are read too. A count is NaN when no summary was printed.
 */
export function tapCounts(output) {
  const count = (key) => {
    const found = [...output.matchAll(new RegExp(`^# ${key} (\\d+)\\s*$`, "gm"))];
    return found.length === 0 ? Number.NaN : found.reduce((sum, match) => sum + Number(match[1]), 0);
  };
  // A `#` in a test's name is printed escaped, so only the reporter's own mark matches.
  const marked = output.match(/^ *(?:not )?ok \d+.* # (?:SKIP|TODO)\b/gm)?.length ?? 0;
  return { pass: count("pass"), skipped: Math.max(count("skipped") + count("todo"), marked) };
}

// One process for each file, so the counts it prints are that file's.
function nodeFile(file, cwd) {
  // Under another test run this variable makes the child report to that run instead of printing its counts.
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  const run = spawnSync(process.execPath, ["--test", "--test-reporter=tap", file], {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: 256 * 1024 * 1024,
  });
  const output = run.stdout ?? "";
  process.stdout.write(output);
  const { pass, skipped } = tapCounts(output);
  // A file that declares no test is reported as one passing test with the file's own path for its name.
  const names = [...output.matchAll(/^# Subtest: (.*)$/gm)].map((match) => match[1].replace(/\\+/g, "/"));
  if (names.length === 1 && names[0].endsWith(file)) return false;
  return run.status === 0 && pass > 0 && skipped === 0;
}

const needsDatabase = (file) => /\/test\/(integration|sdk)\//.test(file);

function vitestFiles(files, { cwd, vitest, databaseEnv, log }) {
  const unset = files.some(needsDatabase) && databaseEnv.find((name) => !process.env[name]);
  if (unset) {
    log(`${unset} is not set; these files need the local database of the README`);
    return () => false;
  }
  mkdirSync(join(cwd, ".artifacts"), { recursive: true });
  rmSync(join(cwd, REPORT), { force: true }); // a stale report proves nothing
  const [bin, ...args] = vitest;
  const flags = ["--reporter=default", "--reporter=json", `--outputFile.json=${REPORT}`];
  const run = spawnSync(bin, [...args, ...flags, ...files], { cwd, stdio: "inherit" });
  // A run that failed, even by an unhandled error that names no file, makes none of them green.
  if (run.status !== 0 || !existsSync(join(cwd, REPORT))) return () => false;
  const { testResults } = JSON.parse(readFileSync(join(cwd, REPORT), "utf8"));
  const results = testResults.map((result) => ({
    file: relative(cwd, result.name).replaceAll("\\", "/"),
    passed:
      result.status === "passed" &&
      result.assertionResults.length > 0 &&
      result.assertionResults.every((one) => one.status === "passed"),
  }));
  return (file) => {
    const own = results.filter((one) => one.file === file);
    return own.length > 0 && own.every((one) => one.passed);
  };
}

export function runFiles(files, { cwd, vitest, databaseEnv = [], log = console.log }) {
  let status = 0;
  withReceipts({ cwd, kind: "test", files, log }, () => {
    const scripts = files.filter((file) => file.endsWith(".mjs"));
    const others = files.filter((file) => !file.endsWith(".mjs"));
    const passed = new Map(scripts.map((file) => [file, nodeFile(file, cwd)]));
    if (others.length > 0) {
      const of = vitestFiles(others, { cwd, vitest, databaseEnv, log });
      for (const file of others) passed.set(file, of(file));
    }
    for (const file of files) log(`-- ${file}: ${passed.get(file) ? "pass" : "FAIL"}`);
    status = files.every((file) => passed.get(file)) ? 0 : 1;
    return (file) => passed.get(file);
  });
  return status;
}
