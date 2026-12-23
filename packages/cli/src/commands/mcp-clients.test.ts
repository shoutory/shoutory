import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeDirectory, temporaryDirectory } from "../../test/support/fakes.js";
import { server, terminal } from "../../test/support/terminal.js";
import { saveCredential } from "../auth/store.js";
import { type Deps, runCli } from "../cli.js";

let home = "";
beforeEach(async () => {
  home = await temporaryDirectory();
});
afterEach(() => removeDirectory(home));

const url = `${server}/mcp`;

async function connect(client: string, flags: string[] = [], overrides: Partial<Deps> = {}) {
  const { deps, written } = terminal(home, { env: {}, platform: "linux", ...overrides });
  const exit = await runCli(["mcp", "connect", "--client", client, "--server", server, ...flags], deps);
  return { exit, written };
}

async function placed(file: string, text: string): Promise<string> {
  const path = join(home, file);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
  return path;
}

const CLIENTS = [
  ["devin", ".config/devin/mcp_config.json", "mcpServers", { url, transport: "http" }],
  ["windsurf", ".config/devin/mcp_config.json", "mcpServers", { url, transport: "http" }],
  ["cline", ".cline/data/settings/cline_mcp_settings.json", "mcpServers", { type: "streamableHttp", url }],
  ["zed", ".config/zed/settings.json", "context_servers", { url }],
] as const;

const asText = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const theirs = { url: "https://theirs.example.test" };

describe.each(CLIENTS)("mcp connect for %s", (client, file, root, entry) => {
  const before = asText({ other: "tok-other1", [root]: { theirs } });

  it("adds its entry, backs the file up, repeats without a change and removes it again", async () => {
    const path = await placed(file, before);
    await expect(connect(client)).resolves.toMatchObject({ exit: 0 });
    const added = asText({ other: "tok-other1", [root]: { theirs, shoutory: entry } });
    await expect(readFile(path, "utf8")).resolves.toBe(added);
    await expect(readFile(`${path}.shoutory-backup`, "utf8")).resolves.toBe(before);
    const again = await connect(client);
    expect(again.written.stdout).toContain("Nothing to change");
    await expect(connect(client, ["--remove"])).resolves.toMatchObject({ exit: 0 });
    await expect(readFile(path, "utf8")).resolves.toBe(before);
  });

  it("shows only its own entry on a dry run, under the key the client reads", async () => {
    const path = await placed(file, before);
    const run = await connect(client, ["--dry-run"]);
    expect(run.written.stdout).toContain(`"${root}": {`);
    expect(run.written.both).not.toMatch(/tok-other1|theirs/);
    await expect(readFile(path, "utf8")).resolves.toBe(before);
    await expect(readdir(dirname(path))).resolves.toHaveLength(1);
  });

  it("creates the file when there is none, with no secret in it", async () => {
    const { deps } = terminal(home, { env: {}, platform: "linux" });
    await saveCredential(deps, { server, kind: "key", key: "shy_canary1" });
    await expect(runCli(["mcp", "connect", "--client", client], deps)).resolves.toBe(0);
    const text = await readFile(join(home, file), "utf8");
    expect(JSON.parse(text)).toEqual({ [root]: { shoutory: entry } });
    expect(text).not.toContain("canary");
  });
});

describe("where the settings file is", () => {
  const windows = { platform: "win32", env: { APPDATA: "" } } as const;

  it.each([
    ["devin", "roaming/devin/mcp_config.json"],
    ["zed", "roaming/Zed/settings.json"],
  ])("is under %%APPDATA%% for %s on Windows", async (client, file) => {
    const env = { APPDATA: join(home, "roaming") };
    await expect(connect(client, [], { ...windows, env })).resolves.toMatchObject({ exit: 0 });
    await expect(readFile(join(home, file), "utf8")).resolves.toContain(url);
  });

  it.each([
    ["linux", "xdg/zed/settings.json"],
    ["darwin", ".config/zed/settings.json"],
  ] as const)("follows XDG_CONFIG_HOME for zed only where zed does: %s", async (platform, file) => {
    const env = { XDG_CONFIG_HOME: join(home, "xdg") };
    await expect(connect("zed", [], { env, platform })).resolves.toMatchObject({ exit: 0 });
    await expect(readFile(join(home, file), "utf8")).resolves.toContain(url);
  });

  it.each(["CLINE_MCP_SETTINGS_PATH", "CLINE_DATA_DIR", "CLINE_DIR"])(
    "is not guessed for cline when %s is set: the steps are printed",
    async (name) => {
      const run = await connect("cline", [], { env: { [name]: join(home, "moved") } });
      expect([run.exit, run.written.stdout]).toEqual([0, expect.stringContaining(url)]);
      expect(run.written.stdout).toContain("streamableHttp");
      await expect(readdir(home)).resolves.toEqual([]);
    },
  );
});
