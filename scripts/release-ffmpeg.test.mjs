import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { blockInto, fetchSource, recipeOf, writeAssets } from "./release-ffmpeg.mjs";

const BYTES = Buffer.from("the source of ffmpeg, as far as this test cares");
const SHA = createHash("sha256").update(BYTES).digest("hex");
const START = "<!-- ffmpeg-source -->";
const END = "<!-- /ffmpeg-source -->";

const DOCKERFILE = `FROM base AS build
RUN echo version=1.0; sha256=${"0".repeat(64)};
FROM base AS ffmpeg
RUN version=9.9.9; \\
  sha256=${SHA}; \\
  file="ffmpeg-$version.tar.xz"; \\
  for url in "https://first.example/releases/$file" \\
    "https://second.example/ffmpeg/$file"; do \\
    curl -o ffmpeg.tar.xz "$url"; \\
  done
RUN tar -xJf ffmpeg.tar.xz \\
  && ./configure --disable-everything \\
    --enable-protocol=file \\
  && make ffmpeg
FROM scratch AS app
`;
const RECIPE = recipeOf(DOCKERFILE);
const [FIRST, SECOND] = RECIPE.urls;

let folder = "";
before(async () => {
  folder = await mkdtemp(join(tmpdir(), "release-ffmpeg-"));
});
after(() => rm(folder, { recursive: true, force: true }));

const given = () => new Response(BYTES);
const gone = () => new Response("", { status: 404 });
const moved = (to) => () => new Response(null, { status: 302, headers: { location: to } });

// Answers by address, and remembers what was asked.
function net(answers) {
  const asked = [];
  const said = [];
  const fetch = async (url, options) => {
    asked.push(String(url));
    assert.equal(options.redirect, "manual");
    assert.ok(options.signal, "no time limit");
    return (answers[String(url)] ?? gone)();
  };
  return { asked, said, fetch, log: (line) => said.push(line) };
}

test("the recipe is the ffmpeg stage's version, sha256, addresses and configure line", () => {
  assert.deepEqual(RECIPE, {
    version: "9.9.9",
    sha256: SHA,
    file: "ffmpeg-9.9.9.tar.xz",
    urls: [
      "https://first.example/releases/ffmpeg-9.9.9.tar.xz",
      "https://second.example/ffmpeg/ffmpeg-9.9.9.tar.xz",
    ],
    configure: "./configure --disable-everything --enable-protocol=file",
  });
});

test("the recipe of the image's own Dockerfile is what that file says", async () => {
  const text = await readFile(resolve(import.meta.dirname, "../docker/Dockerfile"), "utf8");
  const { version, sha256, urls, configure } = recipeOf(text);
  assert.ok(text.includes(`version=${version};`));
  assert.ok(text.includes(`sha256=${sha256};`));
  assert.equal(urls.length, 3);
  assert.ok(urls.every((url) => url.startsWith("https://") && url.includes(version) && !url.includes("$")));
  assert.match(configure, /^\.\/configure --disable-everything .*--enable-muxer=mp4,mov,webm$/);
});

for (const [name, answers, asked] of [
  ["the first address", { [FIRST]: given }, [FIRST]],
  ["the next one when the first is gone", { [SECOND]: given }, [FIRST, SECOND]],
  ["the next one when the first gives other bytes", { [FIRST]: () => new Response("x"), [SECOND]: given }],
  [
    "an https redirect",
    { [FIRST]: moved("https://mirror.example/f"), "https://mirror.example/f": given },
    [FIRST, "https://mirror.example/f"],
  ],
]) {
  test(`the bytes come from ${name}`, async () => {
    const world = net(answers);
    assert.deepEqual(await fetchSource(RECIPE, world), BYTES);
    assert.deepEqual(world.asked, asked ?? [FIRST, SECOND]);
  });
}

const huge = () => new Response(Buffer.alloc(65 * 1024 * 1024));

for (const [name, answer, never] of [
  ["gives other bytes", () => new Response("not the source")],
  ["is gone", gone],
  ["redirects to another scheme", moved("http://first.example/plain"), "http://first.example/plain"],
  ["redirects without end", moved(FIRST)],
  ["gives more than the size limit", huge],
]) {
  test(`it fails, saying so, when every address ${name}`, async () => {
    const world = net({ [FIRST]: answer, [SECOND]: answer });
    await assert.rejects(fetchSource(RECIPE, world), /no address gave the pinned file/);
    assert.ok(!world.asked.includes(never));
    assert.ok(world.asked.length < 20);
    assert.equal(world.said.length, RECIPE.urls.length, "an address failed without a word");
  });
}

test("the tarball and the text file carry the Dockerfile's values", async () => {
  await writeAssets(folder, RECIPE, BYTES);
  assert.deepEqual((await readdir(folder)).sort(), ["ffmpeg-9.9.9.tar.xz", "ffmpeg-9.9.9.txt"]);
  assert.deepEqual(await readFile(join(folder, RECIPE.file)), BYTES);
  const text = await readFile(join(folder, "ffmpeg-9.9.9.txt"), "utf8");
  for (const value of [RECIPE.version, SHA, RECIPE.configure]) assert.ok(text.includes(value), value);
});

const blockOf = (body) => body.slice(body.indexOf(START), body.indexOf(END) + END.length);

for (const [name, body] of [
  ["an empty body", ""],
  ["a body with notes", "## 0.1.0\r\n\r\n* a change  \r\n"],
  ["a body without a last newline", "notes"],
]) {
  test(`${name} gets the block once, after what it held`, () => {
    const made = blockInto(body, RECIPE);
    assert.ok(made.startsWith(body));
    assert.equal(made.split(START).length, 2);
    assert.equal(made.split(END).length, 2);
    const block = blockOf(made);
    for (const value of [RECIPE.version, SHA, RECIPE.configure]) assert.ok(block.includes(value), value);
    assert.equal(blockInto(made, RECIPE), made);
  });
}

test("a block that is there is replaced, and the text around it stays as it was", () => {
  const before = "## 0.1.0\r\n\r\n* a change\r\n\r\n";
  const after = "\r\n\r\nadded by hand $& $1  ";
  const made = blockInto(`${before}${START}\nold\n${END}${after}`, RECIPE);
  assert.ok(made.startsWith(`${before}${START}`));
  assert.ok(made.endsWith(`${END}${after}`));
  assert.ok(!made.includes("\nold\n"));
});

test("the notes are written from the release's answer with no byte of its body changed", async () => {
  const body = "## 0.1.0\r\n\r\n* a `quoted` $(change) — é\r\n";
  const view = join(folder, "view.json");
  const notes = join(folder, "notes.md");
  await writeFile(view, JSON.stringify({ body }));
  const script = resolve(import.meta.dirname, "release-ffmpeg.mjs");
  const run = spawnSync(process.execPath, [script, "notes", view, notes], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const made = await readFile(notes);
  assert.ok(made.subarray(0, Buffer.byteLength(body)).equals(Buffer.from(body)));
  assert.ok(made.toString("utf8").endsWith(END));
});

for (const [name, body] of [
  ["only the opening marker", `a ${START} b`],
  ["only the closing marker", `a ${END} b`],
  ["the markers in the wrong order", `${END} a ${START}`],
  ["two blocks", `${START}${END}${START}${END}`],
]) {
  test(`a body with ${name} fails instead of guessing`, () => {
    assert.throws(() => blockInto(body, RECIPE), /ffmpeg-source markers/);
  });
}
