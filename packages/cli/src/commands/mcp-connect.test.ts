import { lstat, mkdir, readdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { everyFile, removeDirectory, temporaryDirectory } from "../../test/support/fakes.js";
import { server, terminal } from "../../test/support/terminal.js";
import { saveCredential } from "../auth/store.js";
import { type Deps, runCli } from "../cli.js";

let home = "";
beforeEach(async () => {
  home = await temporaryDirectory();
});
afterEach(() => removeDirectory(home));

const url = `${server}/mcp`;

const json = (entry: object) => ({
  other: { keep: "tok-other1" },
  mcpServers: { theirs: { url: "https://theirs.example.test" }, shoutory: entry },
});
const without = {
  other: { keep: "tok-other1" },
  mcpServers: { theirs: { url: "https://theirs.example.test" } },
};
const asText = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

const TOML = '# my settings\nmodel = "x" # keep\n\n[mcp_servers.theirs]\ncommand = "tok-other1"\n';

const CLIENTS = [
  { client: "claude-code", file: ".claude.json", before: asText(without), entry: { type: "http", url } },
  { client: "cursor", file: ".cursor/mcp.json", before: asText(without), entry: { url } },
  { client: "gemini", file: ".gemini/settings.json", before: asText(without), entry: { httpUrl: url } },
  { client: "codex", file: ".codex/config.toml", before: TOML, entry: { url } },
] as const;

type Client = (typeof CLIENTS)[number];

async function placed({ file, before }: { file: string; before: string | Buffer }): Promise<string> {
  const path = join(home, file);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, before, { mode: 0o640 });
  return path;
}

async function connect(client: string, flags: string[] = [], overrides: Partial<Deps> = {}) {
  const { deps, written } = terminal(home, overrides);
  const exit = await runCli(["mcp", "connect", "--client", client, "--server", server, ...flags], deps);
  return { exit, written };
}

const backupOf = (path: string) => `${path}.shoutory-backup`;

/** The file with our entry added and everything else as it was. */
const added = ({ client, before, entry }: Client) =>
  client === "codex" ? `${before}\n[mcp_servers.shoutory]\nurl = "${url}"\n` : asText(json(entry));

describe.each(CLIENTS)("mcp connect for $client", (client) => {
  it("adds its own entry, keeps the rest and backs the file up", async () => {
    const path = await placed(client);
    const run = await connect(client.client);
    expect(run.exit).toBe(0);
    await expect(readFile(path, "utf8")).resolves.toBe(added(client));
    await expect(readFile(backupOf(path), "utf8")).resolves.toBe(client.before);
    expect(run.written.stdout).toContain(backupOf(path));
    expect(run.written.both).not.toContain("tok-other1");
    if (process.platform !== "win32") {
      expect((await stat(path)).mode & 0o777).toBe(0o640);
      expect((await stat(backupOf(path))).mode & 0o777).toBe(0o640);
    }
  });

  it("does nothing the second time, and removes only its own entry", async () => {
    const path = await placed(client);
    await connect(client.client);
    const again = await connect(client.client);
    expect(again.exit).toBe(0);
    await expect(readFile(backupOf(path), "utf8")).resolves.toBe(client.before);
    const removed = await connect(client.client, ["--remove"]);
    expect(removed.exit).toBe(0);
    await expect(readFile(path, "utf8")).resolves.toBe(client.before);
  });

  it("writes nothing on a dry run and prints only its own entry", async () => {
    const path = await placed(client);
    const run = await connect(client.client, ["--dry-run"]);
    expect(run.exit).toBe(0);
    expect(run.written.stdout).toContain(url);
    expect(run.written.both).not.toMatch(/tok-other1|theirs/);
    await expect(readFile(path, "utf8")).resolves.toBe(client.before);
    await expect(readdir(dirname(path))).resolves.not.toContain(basename(backupOf(path)));
  });

  it("leaves a file that does not parse exactly as it was", async () => {
    const broken = '{ "mcpServers": tok-other1';
    const path = await placed({ file: client.file, before: broken });
    const run = await connect(client.client);
    expect(run.exit).toBe(1);
    expect(run.written.both).not.toContain("tok-other1");
    await expect(readFile(path, "utf8")).resolves.toBe(broken);
  });

  it("creates the file when there is none, with no secret in it", async () => {
    const { deps } = terminal(home);
    await saveCredential(deps, { server, kind: "key", key: "shy_canary1" });
    const run = await runCli(["mcp", "connect", "--client", client.client], deps);
    expect(run).toBe(0);
    const text = await readFile(join(home, client.file), "utf8");
    expect(text).toContain(url);
    expect(text).not.toContain("canary");
  });
});

describe.each(CLIENTS)("a dry run of mcp connect for $client", (client) => {
  it("says when nothing would change", async () => {
    await placed(client);
    const nothingToRemove = await connect(client.client, ["--remove", "--dry-run"]);
    await connect(client.client);
    const alreadyThere = await connect(client.client, ["--dry-run"]);
    for (const run of [nothingToRemove, alreadyThere]) {
      expect(run.exit).toBe(0);
      expect(run.written.stdout).toContain("Nothing to change");
      expect(run.written.stdout).not.toContain("Would");
    }
  });
});

const theirs = [
  ["cursor", ".cursor/mcp.json", asText(json({ url: "https://else.example.test/mcp" }))],
  ["codex", ".codex/config.toml", '[mcp_servers.shoutory]\nurl = "https://else.example.test/mcp"\n'],
] as const;

describe("an entry named shoutory that differs", () => {
  it.each(theirs)("is kept for %s without --force", async (client, file, before) => {
    const path = await placed({ file, before });
    const run = await connect(client);
    expect(run.exit).toBe(6);
    expect(run.written.stderr).toContain("--force");
    await expect(readFile(path, "utf8")).resolves.toBe(before);
  });

  it.each(theirs)("is replaced for %s with --force", async (client, file, before) => {
    const path = await placed({ file, before });
    const run = await connect(client, ["--force"]);
    expect(run.exit).toBe(0);
    await expect(readFile(path, "utf8")).resolves.toBe(before.replace("https://else.example.test/mcp", url));
  });
});

describe("the file that is written", () => {
  it("stays a link when it was one, and its target is changed", async () => {
    const real = join(home, "dotfiles", "mcp.json");
    await mkdir(dirname(real), { recursive: true });
    await writeFile(real, asText(without));
    // Windows lets an ordinary account link a folder only, so there the folder is the link.
    const windows = process.platform === "win32";
    const folder = join(home, ".cursor");
    const link = windows ? folder : join(folder, "mcp.json");
    if (windows) {
      await symlink(dirname(real), folder, "junction");
    } else {
      await mkdir(folder, { recursive: true });
      await symlink(real, link, "file");
    }
    await expect(connect("cursor")).resolves.toMatchObject({ exit: 0 });
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    await expect(readFile(real, "utf8")).resolves.toBe(asText(json({ url })));
  });

  it("is not written when it changed since it was read", async () => {
    const path = await placed(CLIENTS[1]);
    const meanwhile = asText({ mcpServers: {} });
    // On Windows the backup is locked down between the read and the write, which is where the change is made.
    const run = await connect("cursor", [], {
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      run: async () => {
        await writeFile(path, meanwhile);
        return { code: 0, stdout: '"host\\user","S-1-5-21-1"\r\n' };
      },
    });
    expect(run.exit).toBe(1);
    await expect(readFile(path, "utf8")).resolves.toBe(meanwhile);
    await expect(everyFile(home)).resolves.not.toContain(url);
  });
});

describe("a client whose folder is set in the environment", () => {
  it.each([
    ["claude-code", "CLAUDE_CONFIG_DIR", ".claude.json"],
    ["codex", "CODEX_HOME", "config.toml"],
    ["gemini", "GEMINI_CLI_HOME", ".gemini/settings.json"],
  ])("is where %s is written, from %s", async (client, name, file) => {
    const elsewhere = join(home, "elsewhere");
    await expect(connect(client, [], { env: { [name]: elsewhere } })).resolves.toMatchObject({ exit: 0 });
    await expect(readFile(join(elsewhere, file), "utf8")).resolves.toContain(url);
    await expect(readdir(home)).resolves.toEqual(["elsewhere"]);
  });
});

describe("removing our Codex table", () => {
  const theirs = '# about theirs\n[mcp_servers.theirs]\ncommand = "x"\n';

  it("leaves the table that follows it and that table's comment", async () => {
    const before = `model = "x"\n\n[mcp_servers.shoutory]\nurl = "${url}"\n\n${theirs}`;
    const path = await placed({ file: ".codex/config.toml", before });
    await expect(connect("codex", ["--remove"])).resolves.toMatchObject({ exit: 0 });
    await expect(readFile(path, "utf8")).resolves.toBe(`model = "x"\n\n${theirs}`);
  });
});

describe("the numbers in a JSON file", () => {
  const NUMBERS = ["12345678901234567890", "1.0", "1E400", "-0", "0.1000000000000000000001"];

  it.each(NUMBERS)("keeps %s as it was written", async (number) => {
    const path = await placed({ file: ".cursor/mcp.json", before: `{\n  "n": ${number}\n}\n` });
    await expect(connect("cursor")).resolves.toMatchObject({ exit: 0 });
    await expect(readFile(path, "utf8")).resolves.toContain(`"n": ${number},`);
  });

  it.each(['{ "mcpServers": 5 }', "5"])("does not take a number for a table: %s", async (before) => {
    const path = await placed({ file: ".cursor/mcp.json", before });
    await expect(connect("cursor")).resolves.toMatchObject({ exit: 1 });
    await expect(readFile(path, "utf8")).resolves.toBe(before);
  });
});

describe("the bytes of a client's file", () => {
  const BOM = "\uFEFF";

  it.each(CLIENTS)("keeps one byte-order mark in the $client file and its backup", async (client) => {
    const path = await placed({ file: client.file, before: `${BOM}${client.before}` });
    await expect(connect(client.client)).resolves.toMatchObject({ exit: 0 });
    await expect(readFile(path, "utf8")).resolves.toBe(`${BOM}${added(client)}`);
    await expect(readFile(backupOf(path), "utf8")).resolves.toBe(`${BOM}${client.before}`);
  });

  it.each(["cursor", "codex"])("refuses a %s file that is not UTF-8, and writes nothing", async (name) => {
    const { file } = CLIENTS.find(({ client }) => client === name) ?? CLIENTS[0];
    // A Latin-1 letter inside a comment or a string: reading it as text would replace it.
    const text = name === "codex" ? "# caf\u00e9\n" : '{ "other": "caf\u00e9" }\n';
    const before = Buffer.from(text, "latin1");
    const path = await placed({ file, before });
    const run = await connect(name);
    expect(run.exit).toBe(1);
    expect(run.written.stderr).toContain("not UTF-8");
    await expect(readFile(path)).resolves.toEqual(before);
    await expect(readdir(dirname(path))).resolves.toHaveLength(1);
  });
});

describe("mcp connect without a file to write", () => {
  it("prints the address and the steps for Claude Desktop", async () => {
    const run = await connect("claude-desktop");
    expect(run.exit).toBe(0);
    expect(run.written.stdout).toContain(url);
    expect(run.written.stdout).toContain("Connectors");
    await expect(readdir(home)).resolves.toEqual([]);
  });

  it.each([
    ["no client", []],
    ["a client it does not know", ["--client", "other"]],
  ])("is a usage error with %s, naming the clients", async (_name, flags) => {
    const { deps, written } = terminal(home);
    await expect(runCli(["mcp", "connect", "--server", server, ...flags], deps)).resolves.toBe(2);
    expect(written.stderr).toContain("claude-code, cursor, codex, gemini, claude-desktop");
  });

  it("is a usage error with no server and no sign-in", async () => {
    const { deps } = terminal(home);
    await expect(runCli(["mcp", "connect", "--client", "cursor"], deps)).resolves.toBe(2);
  });
});
