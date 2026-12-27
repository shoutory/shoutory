#!/usr/bin/env node
// Says whether main moved since the published nightly image: its revision label is compared with this commit. An image
// that cannot be read (the first nightly, or a registry that fails) counts as moved: one image too many does no harm,
// a missing one does.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const REVISION = "org.opencontainers.image.revision";

// `.Image` is one image's configuration, or one per platform where the tag holds an index.
function revisions(image) {
  const images = image.config ? [image] : Object.values(image);
  return images.map((one) => one?.config?.Labels?.[REVISION]);
}

export function moved({ sha, inspect, log }) {
  try {
    const found = revisions(JSON.parse(inspect()));
    return !(found.length > 0 && found.every((revision) => revision === sha));
  } catch (error) {
    log(`could not read the published nightly, so one is built: ${error.message}`);
    return true;
  }
}

if (import.meta.main) {
  const image = `ghcr.io/${process.env.GITHUB_REPOSITORY}:nightly`;
  const args = ["buildx", "imagetools", "inspect", image, "--format", "{{json .Image}}"];
  const built = moved({
    sha: process.env.GITHUB_SHA,
    inspect: () => execFileSync("docker", args, { encoding: "utf8", timeout: 120_000 }),
    log: console.log,
  });
  if (!built) console.log("::notice::main has not moved since the published nightly, so none is built");
  appendFileSync(process.env.GITHUB_OUTPUT, `moved=${built}\n`);
}
