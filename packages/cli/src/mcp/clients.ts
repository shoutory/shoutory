import { isAbsolute, join } from "node:path";
import type { Host } from "../auth/store.js";

export interface Client {
  readonly format: "json" | "toml";
  /** The key of a JSON file under which the client lists its servers. */
  readonly root: string;
  /** The client's own file for the person's user-wide servers. */
  readonly file: (host: Host) => string;
  readonly entry: (url: string) => Readonly<Record<string, string>>;
  /** Paths the program itself makes; any one of them shows it is used on this computer. */
  readonly marks: (host: Host) => readonly string[];
  /** Variables that move the file somewhere this command does not follow. */
  readonly moved?: readonly string[];
}

const folder = (value: string | undefined, otherwise: string) =>
  value !== undefined && isAbsolute(value) ? value : otherwise;

const appData = (host: Host) => folder(host.env.APPDATA, join(host.home, "AppData", "Roaming"));

function zedFolder(host: Host): string {
  if (host.platform === "win32") return join(appData(host), "Zed");
  const config = join(host.home, ".config");
  // On macOS Zed reads ~/.config whatever the variable says.
  return join(host.platform === "darwin" ? config : folder(host.env.XDG_CONFIG_HOME, config), "zed");
}

const devinFolder = (host: Host) =>
  host.platform === "win32" ? join(appData(host), "devin") : join(host.home, ".config", "devin");

const claudeFile = (host: Host) => join(folder(host.env.CLAUDE_CONFIG_DIR, host.home), ".claude.json");
const codexFolder = (host: Host) => folder(host.env.CODEX_HOME, join(host.home, ".codex"));
const geminiFile = (host: Host) =>
  join(folder(host.env.GEMINI_CLI_HOME, host.home), ".gemini", "settings.json");

export const CLIENTS: Readonly<Record<string, Client>> = {
  "claude-code": {
    format: "json",
    root: "mcpServers",
    file: claudeFile,
    entry: (url) => ({ type: "http", url }),
    marks: (host) => [claudeFile(host), folder(host.env.CLAUDE_CONFIG_DIR, join(host.home, ".claude"))],
  },
  cursor: {
    format: "json",
    root: "mcpServers",
    file: (host) => join(host.home, ".cursor", "mcp.json"),
    entry: (url) => ({ url }),
    marks: (host) => [join(host.home, ".cursor")],
  },
  codex: {
    format: "toml",
    root: "mcp_servers",
    file: (host) => join(codexFolder(host), "config.toml"),
    entry: (url) => ({ url }),
    marks: (host) => [codexFolder(host)],
  },
  gemini: {
    format: "json",
    root: "mcpServers",
    file: geminiFile,
    entry: (url) => ({ httpUrl: url }),
    // Other programs keep their data under .gemini, so only the settings file shows Gemini CLI.
    marks: (host) => [geminiFile(host)],
  },
  devin: {
    format: "json",
    root: "mcpServers",
    file: (host) => join(devinFolder(host), "mcp_config.json"),
    entry: (url) => ({ url, transport: "http" }),
    marks: (host) => [devinFolder(host)],
  },
  cline: {
    format: "json",
    root: "mcpServers",
    file: (host) => join(host.home, ".cline", "data", "settings", "cline_mcp_settings.json"),
    entry: (url) => ({ type: "streamableHttp", url }),
    marks: (host) => [join(host.home, ".cline")],
    moved: ["CLINE_MCP_SETTINGS_PATH", "CLINE_DATA_DIR", "CLINE_DIR"],
  },
  zed: {
    format: "json",
    root: "context_servers",
    file: (host) => join(zedFolder(host), "settings.json"),
    entry: (url) => ({ url }),
    marks: (host) => [zedFolder(host)],
  },
};

/** Former names that are still typed. */
export const ALIASES: Readonly<Record<string, string>> = { windsurf: "devin" };
