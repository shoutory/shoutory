import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { everyFile, removeDirectory, temporaryDirectory } from "../../test/support/fakes.js";
import { server, terminal } from "../../test/support/terminal.js";
import { type Deps, runCli } from "../cli.js";

let home = "";
beforeEach(async () => {
  home = await temporaryDirectory();
});
afterEach(() => removeDirectory(home));

async function connect(flags: string[] = [], overrides: Partial<Deps> = {}) {
  const { deps, written } = terminal(home, { env: {}, platform: "linux", ...overrides });
  const exit = await runCli(["mcp", "connect", "--all", "--server", server, ...flags], deps);
  return { exit, written };
}

const folder = (name: string) => mkdir(join(home, name), { recursive: true });
async function placed(file: string, text: string) {
  await mkdir(dirname(join(home, file)), { recursive: true });
  await writeFile(join(home, file), text);
}
const holdsOurs = (file: string) => expect(readFile(join(home, file), "utf8")).resolves.toContain(server);

describe("mcp connect --all", () => {
  it("says that nothing was found, and how to name a client", async () => {
    const run = await connect();
    expect([run.exit, run.written.stdout]).toEqual([0, expect.stringContaining("--client")]);
    expect(run.written.stdout).toContain("No supported AI tool was found");
    await expect(readdir(home)).resolves.toEqual([]);
  });

  it.each([
    [".claude", ".claude.json"],
    [".cursor", ".cursor/mcp.json"],
    [".codex", ".codex/config.toml"],
    [".config/devin", ".config/devin/mcp_config.json"],
    [".cline", ".cline/data/settings/cline_mcp_settings.json"],
    [".config/zed", ".config/zed/settings.json"],
  ])("takes the folder %s as the mark of one tool and writes %s only", async (mark, file) => {
    await folder(mark);
    await expect(connect()).resolves.toMatchObject({ exit: 0 });
    await holdsOurs(file);
    const written = await everyFile(home);
    expect(written.split(server)).toHaveLength(2);
  });

  it("takes Claude Code's own file as its mark", async () => {
    await placed(".claude.json", "{}");
    await expect(connect()).resolves.toMatchObject({ exit: 0 });
    await holdsOurs(".claude.json");
  });

  it("does not take a .gemini folder for Gemini CLI, which other programs share", async () => {
    await folder(".gemini/config");
    const run = await connect();
    expect(run.written.stdout).toContain("No supported AI tool was found");
    await placed(".gemini/settings.json", "{}");
    await expect(connect()).resolves.toMatchObject({ exit: 0 });
    await holdsOurs(".gemini/settings.json");
  });

  it.each([
    ["CODEX_HOME", "config.toml"],
    ["CLAUDE_CONFIG_DIR", ".claude.json"],
  ])("looks for the mark where %s points", async (name, file) => {
    await folder("elsewhere");
    await expect(connect([], { env: { [name]: join(home, "elsewhere") } })).resolves.toMatchObject({
      exit: 0,
    });
    await holdsOurs(join("elsewhere", file));
  });
});

describe("what mcp connect --all does with a tool", () => {
  it("prints the steps of a Cline whose settings were moved, and does not count it as a failure", async () => {
    const run = await connect([], { env: { CLINE_DIR: join(home, "moved") } });
    expect([run.exit, run.written.stdout]).toEqual([0, expect.stringContaining("streamableHttp")]);
    await expect(readdir(home)).resolves.toEqual([]);
  });

  it("writes nothing on a dry run, and removes what it added", async () => {
    await placed(".cursor/mcp.json", "{}\n");
    const dry = await connect(["--dry-run"]);
    expect(dry.written.stdout).toContain("Would write to");
    await expect(readFile(join(home, ".cursor/mcp.json"), "utf8")).resolves.toBe("{}\n");
    await connect();
    await expect(connect(["--remove"])).resolves.toMatchObject({ exit: 0 });
    await expect(readFile(join(home, ".cursor/mcp.json"), "utf8")).resolves.not.toContain(server);
  });

  it("is refused beside --client", async () => {
    await folder(".cursor");
    const run = await connect(["--client", "cursor"]);
    expect([run.exit, run.written.stderr]).toEqual([2, expect.stringContaining("--all")]);
    await expect(readdir(join(home, ".cursor"))).resolves.toEqual([]);
  });
});
