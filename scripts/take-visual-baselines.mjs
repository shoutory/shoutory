#!/usr/bin/env node
// Copies the screenshot baselines a CI run made into the committed folder, each part's pictures from its own artifact.
// Every artifact holds the whole folder, so the other parts' pictures in it are stale and are never copied.
// Only pictures that differ from the committed file (or are new) are taken. Without --screen all of them are copied;
// with --screen, a changed picture of a screen not named stops the run with nothing copied.
// With --dry <folder>, the changed pictures are only downloaded into that folder (outside the repo) to be looked at.
// Usage: node scripts/take-visual-baselines.mjs <run-id> [--screen <prefix> ...] [--dry <folder>]. It never stages or commits.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SNAPSHOTS = join(root, "e2e", "specs", "rtl-visual.spec.ts-snapshots");
const REPO = "shoutory/shoutory";

// <screen>-<width>-<en|ar>-<light|dark>-visual-linux.png
const NAME = /^(?<screen>.+)-(?<width>\d+)-(?<locale>en|ar)-(?<theme>light|dark)-visual-linux\.png$/;

// The visual shards of e2e/shards.json: visual-<language>-<theme or width>.
export const PARTS = Object.keys(JSON.parse(readFileSync(join(root, "e2e", "shards.json"), "utf8"))).filter(
  (shard) => shard.startsWith("visual-"),
);

export function wanted(file, part) {
  const { locale, theme, width } = NAME.exec(file)?.groups ?? {};
  const [, language, cut] = part.split("-");
  return locale === language && (cut === theme || cut === width);
}

const USAGE =
  "usage: take-visual-baselines.mjs <run-id> [--screen <prefix> ...] [--dry <folder outside the repo>]";

export function parseArgs(argv) {
  const [runId, ...rest] = argv;
  const prefixes = [];
  let dry;
  for (let i = 0; i < rest.length; i += 2) {
    if (!rest[i + 1]) throw new Error(USAGE);
    if (rest[i] === "--screen") prefixes.push(rest[i + 1]);
    else if (rest[i] === "--dry" && dry === undefined) dry = resolve(rest[i + 1]);
    else throw new Error(USAGE);
  }
  if (!/^\d+$/.test(runId ?? "")) throw new Error(USAGE);
  const outside =
    dry === undefined || isAbsolute(relative(root, dry)) || relative(root, dry).startsWith("..");
  if (!outside) {
    throw new Error("--dry folder must be outside the repository");
  }
  return { runId, prefixes, dry };
}

function download(runId, part, tmp) {
  const dir = join(tmp, part);
  const artifact = `visual-baselines-${part}`;
  try {
    execFileSync("gh", ["run", "download", runId, "--repo", REPO, "-n", artifact, "-D", dir], {
      stdio: ["ignore", "ignore", "inherit"],
    });
  } catch (error) {
    throw new Error(`artifact ${artifact} of run ${runId} could not be downloaded`, { cause: error });
  }
  return readdirSync(dir)
    .filter((file) => wanted(file, part))
    .map((file) => join(dir, file));
}

// The screens asked for that no language has a picture of; a screen made in one language only is not one of them.
export function unfound(files, prefixes) {
  if (prefixes.length === 0) return files.length === 0 ? ["every screen"] : [];
  const screens = new Set(files.map((file) => NAME.exec(file)?.groups?.screen));
  return prefixes.filter((screen) => !screens.has(screen));
}

// Splits the changed pictures: the ones to copy, and the screens that changed without being named. A named run that
// finds an unnamed screen changed copies nothing, because that screen's baseline is stale and would fail main.
export function decide(changed, prefixes) {
  if (prefixes.length === 0) return { copy: changed, foreign: [] };
  const screenOf = (file) => NAME.exec(file)?.groups?.screen;
  const foreign = [...new Set(changed.map(screenOf).filter((screen) => !prefixes.includes(screen)))];
  return foreign.length > 0 ? { copy: [], foreign } : { copy: changed, foreign };
}

const differs = (source) => {
  const target = join(SNAPSHOTS, basename(source));
  return !existsSync(target) || !readFileSync(target).equals(readFileSync(source));
};

function main() {
  const { runId, prefixes, dry } = parseArgs(process.argv.slice(2));
  const tmp = mkdtempSync(join(tmpdir(), "visual-baselines-"));
  try {
    const downloaded = PARTS.flatMap((part) => download(runId, part, tmp));
    const missing = unfound(
      downloaded.map((path) => basename(path)),
      prefixes,
    );
    if (missing.length > 0) throw new Error(`no picture in any language for: ${missing.join(", ")}`);
    const changed = downloaded.filter(differs);
    if (changed.length === 0) return console.log("no changed screens");
    if (dry !== undefined) {
      mkdirSync(dry, { recursive: true });
      for (const source of changed) copyFileSync(source, join(dry, basename(source)));
      console.log(`downloaded to ${dry}: ${changed.length}`);
      for (const source of changed) console.log(`  ${basename(source)}`);
      return;
    }
    const { copy, foreign } = decide(
      changed.map((path) => basename(path)),
      prefixes,
    );
    if (foreign.length > 0) {
      console.error(`screens changed that were not named, nothing copied: ${foreign.join(", ")}`);
      process.exitCode = 1;
      return;
    }
    for (const source of changed) copyFileSync(source, join(SNAPSHOTS, basename(source)));
    console.log(`copied: ${copy.length}`);
    for (const file of copy) console.log(`  ${file}`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`take-visual-baselines: ${error.message}`);
    process.exit(1);
  }
}
