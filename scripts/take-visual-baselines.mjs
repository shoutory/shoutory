#!/usr/bin/env node
// Copies the screenshot baselines a CI run made into the committed folder, each locale from its own artifact.
// Every artifact holds the whole folder, so the other locale's pictures in it are stale and are never copied.
// Usage: node scripts/take-visual-baselines.mjs <run-id> [--screen <prefix> ...]. It never stages or commits.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SNAPSHOTS = join(root, "e2e", "specs", "rtl-visual.spec.ts-snapshots");
const REPO = "shoutory/shoutory";

// <screen>-<width>-<en|ar>-<light|dark>-visual-linux.png
const NAME = /^(?<screen>.+)-\d+-(?<locale>en|ar)-(?:light|dark)-visual-linux\.png$/;

export function wanted(file, locale, screens) {
  const match = NAME.exec(file)?.groups;
  if (match?.locale !== locale) return false;
  return screens.length === 0 || screens.some((screen) => match.screen === screen);
}

function parseArgs(argv) {
  const [runId, ...rest] = argv;
  const prefixes = [];
  for (let i = 0; i < rest.length; i += 2) {
    if (rest[i] !== "--screen" || !rest[i + 1])
      throw new Error("usage: take-visual-baselines.mjs <run-id> [--screen <prefix> ...]");
    prefixes.push(rest[i + 1]);
  }
  if (!/^\d+$/.test(runId ?? ""))
    throw new Error("usage: take-visual-baselines.mjs <run-id> [--screen <prefix> ...]");
  return { runId, prefixes };
}

function download(runId, locale, prefixes, tmp) {
  const dir = join(tmp, locale);
  try {
    execFileSync(
      "gh",
      ["run", "download", runId, "--repo", REPO, "-n", `visual-baselines-visual-${locale}`, "-D", dir],
      {
        stdio: ["ignore", "ignore", "inherit"],
      },
    );
  } catch (error) {
    throw new Error(`artifact visual-baselines-visual-${locale} of run ${runId} could not be downloaded`, {
      cause: error,
    });
  }
  return readdirSync(dir)
    .filter((file) => wanted(file, locale, prefixes))
    .map((file) => join(dir, file));
}

// The screens asked for that no language has a picture of; a screen made in one language only is not one of them.
export function unfound(files, prefixes) {
  if (prefixes.length === 0) return files.length === 0 ? ["every screen"] : [];
  const screens = new Set(files.map((file) => NAME.exec(file)?.groups?.screen));
  return prefixes.filter((screen) => !screens.has(screen));
}

function copyAll(paths, report) {
  for (const source of paths) {
    const file = basename(source);
    const target = join(SNAPSHOTS, file);
    const isNew = !existsSync(target);
    if (!isNew && readFileSync(target).equals(readFileSync(source))) {
      report.unchanged += 1;
      continue;
    }
    copyFileSync(source, target);
    report[isNew ? "added" : "changed"].push(file);
  }
}

function main() {
  const { runId, prefixes } = parseArgs(process.argv.slice(2));
  const tmp = mkdtempSync(join(tmpdir(), "visual-baselines-"));
  const report = { added: [], changed: [], unchanged: 0 };
  try {
    const downloaded = ["en", "ar"].flatMap((locale) => download(runId, locale, prefixes, tmp));
    const missing = unfound(
      downloaded.map((path) => basename(path)),
      prefixes,
    );
    if (missing.length > 0) throw new Error(`no picture in any language for: ${missing.join(", ")}`);
    copyAll(downloaded, report);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  for (const [title, list] of [
    ["new", report.added],
    ["changed", report.changed],
  ]) {
    console.log(`${title}: ${list.length}`);
    for (const file of list) console.log(`  ${file}`);
  }
  console.log(`unchanged: ${report.unchanged}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`take-visual-baselines: ${error.message}`);
    process.exit(1);
  }
}
