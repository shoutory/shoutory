import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { discordConformance } from "@shoutory/provider-discord/conformance";
import { mastodonConformance } from "@shoutory/provider-mastodon/conformance";
import { telegramConformance } from "@shoutory/provider-telegram/conformance";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const script = join(root, "scripts/live-conformance.mjs");
const scratch: string[] = [];

// The script loads the built packages. The two projects it needs are built here, always, with the compiler of the
// repository: an up-to-date build is a no-op, and another test file's build of one package never stands in for them.
beforeAll(() => {
  const tsc = join(root, "node_modules/typescript/bin/tsc");
  const built = spawnSync(process.execPath, [tsc, "-b", "packages/provider-registry", "packages/testkit"], {
    cwd: root,
    encoding: "utf8",
  });
  expect(built.status, built.stdout + built.stderr).toBe(0);
}, 300_000);

afterEach(() => {
  for (const folder of scratch.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function folderOfOwn(): string {
  const folder = mkdtempSync(join(tmpdir(), "live-conformance-"));
  scratch.push(folder);
  return folder;
}

function run(args: string[], nodeArgs: string[] = []) {
  return spawnSync(process.execPath, [...nodeArgs, script, ...args], { encoding: "utf8", timeout: 60_000 });
}

// A live run with no network: `undici`, which the egress client sends through, is replaced by one that answers from
// `answers` and notes each method, and no socket can connect.
function liveRun(
  folder: string,
  args: string[],
  answers: Record<string, unknown> = {},
  credentialsText = JSON.stringify({ botToken: "4242:conformance-token-1", chatId: "-100777" }),
  provider = "telegram",
) {
  const log = join(folder, "methods.log");
  const fake = join(folder, "undici.mjs");
  const preload = join(folder, "preload.mjs");
  writeFileSync(
    fake,
    `import { appendFileSync } from "node:fs";
import { Readable } from "node:stream";
export class Agent { close() {} }
export async function request(url) {
  const method = url.slice(url.lastIndexOf("/") + 1);
  appendFileSync(${JSON.stringify(log)}, method + "\\n");
  const result = ${JSON.stringify(answers)}[method];
  const body = Readable.from([Buffer.from(JSON.stringify({ ok: true, result }))]);
  return { statusCode: 200, headers: { "content-type": "application/json" }, body };
}
`,
  );
  writeFileSync(
    preload,
    `import { registerHooks } from "node:module";
import net from "node:net";
net.Socket.prototype.connect = () => { throw new Error("a test opens no connection"); };
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === "undici"
      ? { url: ${JSON.stringify(pathToFileURL(fake).href)}, shortCircuit: true }
      : next(specifier, context),
});
`,
  );
  const credentials = join(folder, "credentials.json");
  writeFileSync(credentials, credentialsText);
  const result = run(
    [provider, "--mode", "live", "--credentials", credentials, "--written-yes", "yes", ...args],
    ["--import", pathToFileURL(preload).href],
  );
  const methods = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
  return { ...result, methods };
}

const PRIVATE_CHAT = { id: -100, type: "channel", title: "seen chat title" };
const SENT = { message_id: 7, chat: PRIVATE_CHAT, date: 1, text: "seen message text" };

describe("what a live run says it verifies and takes as given", () => {
  it.each([
    ["mastodon", mastodonConformance.facts.verifies, /visibility/],
    ["telegram", telegramConformance.facts.verifies, /getChat.*no public username/],
    ["discord", discordConformance.facts.takesAsGiven, /private/],
  ])("%s", (_name, lines, pattern) => {
    expect(lines.some((line) => pattern.test(line))).toBe(true);
  });
});

// The script loads the built packages, which the typecheck step builds first.
describe("the live script", () => {
  it("plans a simulator run for a private write and writes the recording", () => {
    const folder = folderOfOwn();
    const out = join(folder, "recording.json");
    const result = run(["mastodon", "--mode", "simulator", "--out", out]);
    expect(result.stdout).toContain("provider mastodon, simulator, private");
    expect(result.stdout).toContain("verifies: every write sends the visibility parameter as private");
    expect(existsSync(out)).toBe(true);
  });

  it("refuses a live run that has no written yes, before it reads any credential", () => {
    const result = run(["mastodon", "--mode", "live"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("a live run needs the first written yes argument");
  });
});

// `--only mention-unknown` in a folder, with its state and recording files named there.
const onlyMention = (folder: string, state = "state.json", out = "out.json") => [
  "--state",
  join(folder, state),
  "--only",
  "mention-unknown",
  "--out",
  join(folder, out),
];

// [what is wrong, the arguments for a folder that holds `taken.json`, what is said]
const REFUSED: readonly [string, (folder: string) => string[], RegExp][] = [
  [
    "a state file that exists, in phase 1",
    (folder) => ["--state", join(folder, "taken.json"), "--phase", "1"],
    /the state file exists/,
  ],
  [
    "a state file that exists, with --only",
    (folder) => onlyMention(folder, "taken.json"),
    /the state file exists/,
  ],
  [
    "a state file in a folder that does not exist",
    (folder) => ["--state", join(folder, "no-folder", "state.json"), "--phase", "1"],
    /--state file cannot be written/,
  ],
  ["a recording file that exists", (folder) => onlyMention(folder, "state.json", "taken.json"), /--out/],
  [
    "a recording file that is the state file",
    (folder) => onlyMention(folder, "state.json", "state.json"),
    /--out/,
  ],
  [
    "a recording file that is the credentials file",
    (folder) => onlyMention(folder, "state.json", "credentials.json"),
    /--out/,
  ],
  [
    "a recording file in a folder that does not exist",
    (folder) => onlyMention(folder, "state.json", join("no-folder", "out.json")),
    /--out file cannot be written/,
  ],
  [
    "a recording file under a file",
    (folder) => onlyMention(folder, "state.json", join("taken.json", "out.json")),
    /--out file cannot be written/,
  ],
];

describe("what the live script does before and after a request", () => {
  it.each(REFUSED)("refuses %s before any request", (_name, argsIn, said) => {
    const folder = folderOfOwn();
    writeFileSync(join(folder, "taken.json"), "kept");
    const result = liveRun(folder, argsIn(folder), { getChat: PRIVATE_CHAT, sendMessage: SENT });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(said);
    expect(result.methods).toEqual([]);
    expect(readFileSync(join(folder, "taken.json"), "utf8")).toBe("kept");
    for (const made of ["state.json", "out.json", "no-folder"])
      expect(existsSync(join(folder, made))).toBe(false);
  });

  // A parser's own message quotes the file it could not read.
  it.each([
    ["--credentials", '{"botToken": "4242:seen-secret-1" "chatId": "-100777"}', "1"],
    ["--state", '{"ids": [["old", "seen-secret-1" ]', "2"],
  ])("says only that the %s file is not valid JSON", (option, broken, phase) => {
    const folder = folderOfOwn();
    const state = join(folder, "state.json");
    if (option === "--state") writeFileSync(state, broken);
    const args = ["--state", state, "--phase", phase, "--out", join(folder, "out.json")];
    const credentials = option === "--credentials" ? broken : undefined;
    const result = liveRun(folder, args, {}, credentials);
    expect(result.status).toBe(1);
    expect(result.stderr).toBe(`the ${option} file is not valid JSON\n`);
    expect(result.stdout).not.toContain("seen-secret");
    expect(result.methods).toEqual([]);
  });
});

describe("what the live script refuses to use", () => {
  it.each([
    ["mastodon", { instanceHost: "social.example", accessToken: "seen-secret\nsecond-line" }],
    ["telegram", { botToken: "4242:seen-secret", chatId: "-100\u0007777" }],
  ])("refuses a %s credential with a control character, quoting none of it", (provider, credentials) => {
    const folder = folderOfOwn();
    const args = ["--state", join(folder, "state.json"), "--phase", "1"];
    const result = liveRun(folder, args, {}, JSON.stringify(credentials), provider);
    expect(result.status).toBe(1);
    expect(result.stderr).toBe("the --credentials file holds a value with a control character\n");
    expect(result.stdout).not.toContain("seen-secret");
    expect(result.methods).toEqual([]);
  });

  it.each([
    ["a list", "[]"],
    ["ids that are one text", '{"ids": "seen-secret-1", "exchanges": []}'],
    ["an id with no value", '{"ids": [["seen-secret-1"]], "exchanges": []}'],
    ["no exchanges", '{"ids": []}'],
    ["an exchange of another shape", '{"ids": [], "exchanges": [{"seen-secret-1": 1}]}'],
  ])("refuses a state file that holds %s, before any request", (_name, held) => {
    const folder = folderOfOwn();
    const state = join(folder, "state.json");
    writeFileSync(state, held);
    const args = ["--state", state, "--phase", "2", "--out", join(folder, "out.json")];
    const result = liveRun(folder, args);
    expect(result.status).toBe(1);
    expect(result.stderr).toBe("the --state file does not hold the state of a run\n");
    expect(result.methods).toEqual([]);
  });
});

describe("what a live run of named steps does", () => {
  it("runs the check before the first write under --only, and stops at a public chat", () => {
    const folder = folderOfOwn();
    const chat = { ...PRIVATE_CHAT, username: "seen_public_name" };
    const result = liveRun(folder, onlyMention(folder), { getChat: chat, sendMessage: SENT });
    expect(result.stderr).toContain("stopped before any write: the chat has a public username");
    expect(result.methods).toEqual(["getChat"]);
    expect(existsSync(join(folder, "out.json"))).toBe(false);
  });

  it("writes a recording that names the steps it played and holds no text of the chat", () => {
    const folder = folderOfOwn();
    const result = liveRun(folder, onlyMention(folder), { getChat: PRIVATE_CHAT, sendMessage: SENT });
    expect(result.stderr).toBe("");
    expect(result.methods).toEqual(["getChat", "sendMessage"]);
    const text = readFileSync(join(folder, "out.json"), "utf8");
    expect(JSON.parse(text)).toMatchObject({ origin: "live", scenarios: ["mention-unknown"] });
    for (const kept of ["seen message text", "seen chat title", "Conformance run", "4242", "100777"])
      expect(text).not.toContain(kept);
  });
});
