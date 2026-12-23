import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeDirectory, temporaryDirectory } from "../../test/support/fakes.js";
import { server, terminal } from "../../test/support/terminal.js";
import { runCli } from "../cli.js";

let home = "";
beforeEach(async () => {
  home = await temporaryDirectory();
});
afterEach(() => removeDirectory(home));

// No variable points outside the temporary home.
async function connect(...flags: string[]) {
  const { deps, written } = terminal(home, { env: {} });
  const exit = await runCli(["mcp", "connect", ...flags, "--server", server], deps);
  return { exit, written };
}

async function placed(file: string, text: string): Promise<string> {
  const path = join(home, file);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
  return path;
}

const FILES = {
  cursor: ".cursor/mcp.json",
  devin: ".config/devin/mcp_config.json",
  cline: ".cline/data/settings/cline_mcp_settings.json",
  zed: ".config/zed/settings.json",
} as const;
type Name = keyof typeof FILES;

// The address is the one asked for, so reading only one of the two would answer "already there".
const OURS = `"shoutory": { "url": "${server}/mcp" }`;

describe("S a file that cannot be edited safely", () => {
  it.each<[Name, string, string]>([
    ["cursor", "our key twice", `{ "mcpServers": { ${OURS}, ${OURS} } }`],
    ["cursor", "the server list twice", `{ "mcpServers": {}, "mcpServers": { ${OURS} } }`],
    ["zed", "our key twice", `{ "context_servers": { ${OURS}, ${OURS} } }`],
    ["zed", "the server list twice", `{ "context_servers": {}, "context_servers": {} }`],
    ["devin", "a syntax error", '{ "mcpServers": { '],
    ["cline", "a syntax error", '{ "mcpServers": { '],
    ["zed", "a syntax error", '{ "context_servers": { '],
    ["devin", "a root that is a list", "[]"],
    ["cline", "a root that is a list", "[]"],
    ["zed", "a root that is a list", "[]"],
  ])("S is left alone for %s with %s", async (client, _what, text) => {
    const path = await placed(FILES[client], text);
    const run = await connect("--client", client);
    expect(run.exit).not.toBe(0);
    expect(run.written.stderr).toContain(path);
    await expect(readFile(path, "utf8")).resolves.toBe(text);
  });
});

describe("S mcp connect --all", () => {
  it("S exits non-zero when one tool fails, and still writes the others", async () => {
    await placed(FILES.cursor, "{ ");
    await mkdir(join(home, ".claude"));
    const run = await connect("--all");
    expect(run.exit).not.toBe(0);
    await expect(readFile(join(home, ".claude.json"), "utf8")).resolves.toContain(`${server}/mcp`);
  });
});
