import { isAbsolute, join } from "node:path";
import type { Host } from "../auth/store.js";

export interface Client {
  readonly format: "json" | "toml";
  /** The client's own file for the person's user-wide servers. */
  readonly file: (host: Host) => string;
  readonly entry: (url: string) => Readonly<Record<string, string>>;
}

const folder = (value: string | undefined, otherwise: string) =>
  value !== undefined && isAbsolute(value) ? value : otherwise;

export const CLIENTS: Readonly<Record<string, Client>> = {
  "claude-code": {
    format: "json",
    file: (host) => join(folder(host.env.CLAUDE_CONFIG_DIR, host.home), ".claude.json"),
    entry: (url) => ({ type: "http", url }),
  },
  cursor: {
    format: "json",
    file: (host) => join(host.home, ".cursor", "mcp.json"),
    entry: (url) => ({ url }),
  },
  codex: {
    format: "toml",
    file: (host) => join(folder(host.env.CODEX_HOME, join(host.home, ".codex")), "config.toml"),
    entry: (url) => ({ url }),
  },
  gemini: {
    format: "json",
    file: (host) => join(folder(host.env.GEMINI_CLI_HOME, host.home), ".gemini", "settings.json"),
    entry: (url) => ({ httpUrl: url }),
  },
};
