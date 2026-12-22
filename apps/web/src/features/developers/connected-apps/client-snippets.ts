/** What each client is given to reach this server, as its own documentation writes it. */
export interface ClientSnippet {
  readonly id: string;
  /** A product name, never translated. */
  readonly name: string;
  readonly code: string;
  /** Run or typed after the first text, where the client needs a second step to sign in. */
  readonly signIn?: string;
  /** The file the text goes into. */
  readonly file?: string;
}

/** Product names of the other apps that are only given the server's address. */
export const OTHER_CLIENTS = [
  "Gemini app",
  "Gemini Enterprise",
  "Grok",
  "Grok Build",
  "Microsoft Copilot Studio",
  "Mistral Le Chat",
  "Perplexity",
  "xAI API",
  "Zed",
] as const;

const json = (value: unknown) => JSON.stringify(value, null, 2);

export const clientSnippets = (url: string): readonly ClientSnippet[] => [
  {
    id: "claude-code",
    name: "Claude Code",
    code: `claude mcp add --transport http shoutory ${url}`,
    signIn: "/mcp",
  },
  { id: "claude", name: "Claude", code: url },
  { id: "chatgpt", name: "ChatGPT", code: url },
  {
    id: "codex",
    name: "Codex",
    code: `[mcp_servers.shoutory]\nurl = "${url}"`,
    signIn: "codex mcp login shoutory",
    file: "~/.codex/config.toml",
  },
  {
    id: "vscode",
    name: "VS Code Copilot",
    code: json({ mcpServers: { shoutory: { type: "http", url } } }),
    file: "~/.copilot/mcp-config.json",
  },
  {
    id: "cursor",
    name: "Cursor",
    code: json({ mcpServers: { shoutory: { url } } }),
    file: "~/.cursor/mcp.json",
  },
  {
    id: "gemini",
    name: "Gemini CLI",
    code: json({ mcpServers: { shoutory: { httpUrl: url } } }),
    file: "~/.gemini/settings.json",
  },
];
