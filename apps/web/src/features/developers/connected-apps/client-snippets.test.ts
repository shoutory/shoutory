import { describe, expect, it } from "vitest";
import { clientSnippets } from "./client-snippets";

const URL_HERE = "https://social.example.test/mcp";
const snippets = new Map(clientSnippets(URL_HERE).map((one) => [one.id, one]));
const parsed = (id: string) => JSON.parse(snippets.get(id)?.code ?? "null");

describe("the text given to each client", () => {
  it.each([
    ["claude-code", `claude mcp add --transport http shoutory ${URL_HERE}`, "/mcp"],
    ["claude", URL_HERE, undefined],
    ["chatgpt", URL_HERE, undefined],
    ["codex", `[mcp_servers.shoutory]\nurl = "${URL_HERE}"`, "codex mcp login shoutory"],
  ])("is this server's address for %s", (id, code, signIn) => {
    expect(snippets.get(id)?.code).toBe(code);
    expect(snippets.get(id)?.signIn).toBe(signIn);
  });

  it("names the file Codex reads", () => {
    expect(snippets.get("codex")?.file).toBe("~/.codex/config.toml");
  });

  it.each([
    ["vscode", { type: "http", url: URL_HERE }, "~/.copilot/mcp-config.json"],
    ["cursor", { url: URL_HERE }, "~/.cursor/mcp.json"],
    ["gemini", { httpUrl: URL_HERE }, "~/.gemini/settings.json"],
  ])("is the server entry for %s and its file", (id, entry, file) => {
    expect(parsed(id)).toEqual({ mcpServers: { shoutory: entry } });
    expect(snippets.get(id)?.file).toBe(file);
  });

  it("covers the seven clients and no other", () => {
    expect([...snippets.keys()]).toEqual([
      "claude-code",
      "claude",
      "chatgpt",
      "codex",
      "vscode",
      "cursor",
      "gemini",
    ]);
  });
});
