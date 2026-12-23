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

async function connect(client: string, ...flags: string[]) {
  const { deps, written } = terminal(home, { env: {} });
  const exit = await runCli(["mcp", "connect", "--client", client, "--server", server, ...flags], deps);
  return { exit, written };
}

async function placed(file: string, text: string): Promise<string> {
  const path = join(home, file);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
  return path;
}

const before = (indent: string, end: string) =>
  [
    "// my servers",
    "{",
    `${indent}"n": 12345678901234567890, // keep`,
    `${indent}"mcpServers": {`,
    `${indent}${indent}/* theirs */`,
    `${indent}${indent}"theirs": {`,
    `${indent}${indent}${indent}"url": "https://theirs.example.test"`,
    `${indent}${indent}},`,
    `${indent}},`,
    "}",
    "",
  ].join(end);

describe("a JSON file with comments and trailing commas", () => {
  it.each([
    ["two spaces", "  ", "\n"],
    ["tabs", "\t", "\n"],
    ["Windows line ends", "  ", "\r\n"],
  ])("keeps them through adding and removing, with %s", async (_name, indent, end) => {
    const path = await placed(".cursor/mcp.json", before(indent, end));
    await expect(connect("cursor")).resolves.toMatchObject({ exit: 0 });
    const added = await readFile(path, "utf8");
    for (const kept of before(indent, end).split(end)) expect(added).toContain(kept);
    expect(added).toContain(`${indent}${indent}"shoutory": {${end}${indent}${indent}${indent}"url"`);
    expect(added.split(end).join("")).not.toContain("\n");
    await expect(connect("cursor", "--remove")).resolves.toMatchObject({ exit: 0 });
    await expect(readFile(path, "utf8")).resolves.toBe(before(indent, end));
  });

  const ours = `"shoutory": { "url": "${server}/mcp" }`;

  it.each([
    ["our only entry, with a trailing comma", `{"mcpServers": {${ours},},}`, `{"mcpServers": {},}`],
    [
      "the last of two, with a trailing comma",
      `{\n  "mcpServers": {\n    "a": {},\n    ${ours},\n  },\n}\n`,
      `{\n  "mcpServers": {\n    "a": {},\n  },\n}\n`,
    ],
    ["the first of two", `{"mcpServers": {${ours}, "a": {}}}`, `{"mcpServers": { "a": {}}}`],
    [
      "comments and a commented-out server around it",
      `{\n  "mcpServers": {\n    // before\n    "a": {}, // about a\n    // "old": {},\n    ${ours} /* c */\n    // after\n  }\n}\n`,
      `{\n  "mcpServers": {\n    // before\n    "a": {} // about a\n    // "old": {},\n    /* c */\n    // after\n  }\n}\n`,
    ],
    [
      "Windows line ends",
      `{\r\n  "mcpServers": {\r\n    "a": {},\r\n    // kept\r\n    ${ours}\r\n  }\r\n}\r\n`,
      `{\r\n  "mcpServers": {\r\n    "a": {}\r\n    // kept\r\n  }\r\n}\r\n`,
    ],
  ])("takes out only our entry and its comma: %s", async (_name, text, left) => {
    const path = await placed(".cursor/mcp.json", text);
    await expect(connect("cursor", "--remove")).resolves.toMatchObject({ exit: 0 });
    await expect(readFile(path, "utf8")).resolves.toBe(left);
  });
});
