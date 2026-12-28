#!/usr/bin/env node
// Puts the FFmpeg source of the released image beside the release. Everything it says comes from the ffmpeg stage of
// docker/Dockerfile. `assets <folder>` downloads the tarball, checks its sha256 and writes it with a text file;
// `notes <view.json> <notes.md>` writes the release body with the marked block, from `gh release view --json body`.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const START = "<!-- ffmpeg-source -->";
const END = "<!-- /ffmpeg-source -->";
const TIME_LIMIT_MS = 300_000;
const SIZE_LIMIT = 64 * 1024 * 1024;
const REDIRECTS = 5;

const found = (text, pattern, what) => {
  const match = pattern.exec(text);
  if (!match) throw new Error(`the ffmpeg stage of the Dockerfile names no ${what}`);
  return match[1];
};

export function recipeOf(dockerfile) {
  const stage = found(dockerfile, /^FROM \S+ AS ffmpeg$([\s\S]*?)(?=^FROM )/m, "stage");
  const version = found(stage, /\bversion=(\d+(?:\.\d+)*);/, "version");
  const sha256 = found(stage, /\bsha256=([0-9a-f]{64});/, "sha256");
  const file = `ffmpeg-${version}.tar.xz`;
  const list = found(stage, /\bfor url in ([\s\S]*?); do/, "address");
  const urls = [...list.matchAll(/"([^"]+)"/g)].map(([, url]) =>
    url.replaceAll("$file", file).replaceAll("$version", version),
  );
  if (urls.length === 0 || urls.some((url) => url.includes("$"))) {
    throw new Error("an address of the ffmpeg stage cannot be read");
  }
  const configure = found(stage, /(\.\/configure[\s\S]*?)\s*\\\r?\n\s*&& make/, "configure line");
  return { version, sha256, file, urls, configure: configure.replaceAll(/\s*\\\r?\n\s*/g, " ") };
}

// The redirects are followed here, so that none can leave the scheme of the address.
async function answerOf(address, fetch, signal) {
  let url = new URL(address);
  for (let hop = 0; hop <= REDIRECTS; hop += 1) {
    const response = await fetch(url, { redirect: "manual", signal });
    if (response.status < 300 || response.status >= 400) return response;
    await response.body?.cancel();
    const next = new URL(response.headers.get("location") ?? "", url);
    if (next.protocol !== url.protocol) throw new Error(`redirected to ${next.protocol}`);
    url = next;
  }
  throw new Error("redirected too many times");
}

async function download(address, fetch) {
  const response = await answerOf(address, fetch, AbortSignal.timeout(TIME_LIMIT_MS));
  if (!response.ok) throw new Error(`answered ${response.status}`);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > SIZE_LIMIT) throw new Error("more bytes than the source can have");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** The pinned tarball, from the first address that gives it. */
export async function fetchSource(recipe, { fetch, log }) {
  for (const url of recipe.urls) {
    try {
      const bytes = await download(url, fetch);
      if (createHash("sha256").update(bytes).digest("hex") !== recipe.sha256) throw new Error("other bytes");
      log(`${recipe.file} from ${url}`);
      return bytes;
    } catch (error) {
      log(`${url}: ${error.message}`);
    }
  }
  throw new Error(`no address gave the pinned file ${recipe.file}`);
}

const factsOf = ({ version, sha256, configure }) =>
  [`- Version: ${version}`, `- SHA-256: \`${sha256}\``, `- Configure line: \`${configure}\``].join("\n");

export async function writeAssets(folder, recipe, bytes) {
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, recipe.file), bytes);
  const text = `FFmpeg source of the Shoutory image\n\n${factsOf(recipe).replaceAll("`", "")}\n`;
  await writeFile(join(folder, `ffmpeg-${recipe.version}.txt`), text);
}

const count = (text, part) => text.split(part).length - 1;

/** The body with the block: replaced where it is, else added at the end. No other byte changes. */
export function blockInto(body, recipe) {
  const about = `The image holds ffmpeg and ffprobe, built from this source, attached here as \`${recipe.file}\`.`;
  const block = [START, "### FFmpeg source", "", about, "", factsOf(recipe), END].join("\n");
  const [start, end] = [body.indexOf(START), body.indexOf(END)];
  if (start < 0 && end < 0) return body === "" ? block : `${body}\n\n${block}`;
  if (count(body, START) !== 1 || count(body, END) !== 1 || end < start) {
    throw new Error("the ffmpeg-source markers of the release body are not one pair in order");
  }
  return `${body.slice(0, start)}${block}${body.slice(end + END.length)}`;
}

async function main([command, first, second]) {
  const dockerfile = resolve(import.meta.dirname, "../docker/Dockerfile");
  const recipe = recipeOf(await readFile(dockerfile, "utf8"));
  const log = (line) => process.stdout.write(`${line}\n`);
  if (command === "assets" && first) {
    await writeAssets(first, recipe, await fetchSource(recipe, { fetch, log }));
  } else if (command === "notes" && first && second) {
    const { body } = JSON.parse(await readFile(first, "utf8"));
    if (typeof body !== "string") throw new Error("the release answer holds no body");
    await writeFile(second, blockInto(body, recipe));
  } else {
    throw new Error("usage: release-ffmpeg.mjs assets <folder> | notes <view.json> <notes.md>");
  }
}

if (import.meta.main) await main(process.argv.slice(2));
