#!/usr/bin/env node
// Keeps the system packages of the browser jobs between runs, so a slow mirror is asked for them only once.
// apt takes a file already in its archives folder on its size alone, so a restored file is handed to it only after
// its SHA-256 matched the index that `apt-get update` fetched and verified by signature.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const ARCHIVES = "/var/cache/apt/archives";
const KEEP = "/etc/apt/apt.conf.d/99-keep-debs";
const PACKAGE_FILE = /^([a-z0-9][a-z0-9+.-]*)_([A-Za-z0-9.+~%-]+)_[a-z0-9-]+\.deb$/;

const debsIn = (dir) =>
  existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true }).filter(
        (file) => file.isFile() && PACKAGE_FILE.test(file.name),
      )
    : [];

export const indexHashes = (records) => [...records.matchAll(/^SHA256: ([0-9a-f]{64})$/gm)].map((m) => m[1]);

export function copyVerified(from, to, hashesOf) {
  for (const { name: file } of debsIn(from)) {
    const [, name, version] = PACKAGE_FILE.exec(file);
    const hash = createHash("sha256")
      .update(readFileSync(join(from, file)))
      .digest("hex");
    if (hashesOf(name, decodeURIComponent(version)).includes(hash))
      copyFileSync(join(from, file), join(to, file));
    else process.stdout.write(`dropped ${file}: not what the package index holds\n`);
  }
}

function sudo(args, input) {
  const run = spawnSync("sudo", args, {
    input,
    stdio: [input === undefined ? "ignore" : "pipe", "inherit", "inherit"],
  });
  if (run.status !== 0) throw new Error(`sudo ${args[0]} failed`);
}

function fromIndex(name, version) {
  const run = spawnSync("apt-cache", ["show", `${name}=${version}`], { encoding: "utf8" });
  // A version the index no longer holds ends with a failure status and no record.
  return run.status === 0 ? indexHashes(run.stdout) : [];
}

function seed(dir) {
  sudo(["tee", KEEP], 'APT::Keep-Downloaded-Packages "true";\n');
  if (debsIn(dir).length === 0) return;
  sudo(["apt-get", "update"]);
  const checked = mkdtempSync(join(tmpdir(), "apt-debs-"));
  copyVerified(dir, checked, fromIndex);
  const files = debsIn(checked).map((file) => join(checked, file.name));
  if (files.length > 0) sudo(["cp", ...files, ARCHIVES]);
  rmSync(checked, { recursive: true });
}

function save(dir) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const { name } of debsIn(ARCHIVES)) copyFileSync(join(ARCHIVES, name), join(dir, name));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [mode, dir] = process.argv.slice(2);
  const run = { seed, save }[mode];
  if (!run || !dir) throw new Error("use: apt-debs.mjs seed|save <folder>");
  run(dir);
}
