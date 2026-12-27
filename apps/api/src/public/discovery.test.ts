import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { offlineApp } from "../../test/support/offline-app.js";

// What anyone may read about the server: llms.txt, the developer pages it lists and the two machine files.
const ROOT = new URL("../../../../", import.meta.url);
const repositoryFile = (path: string) => readFileSync(new URL(path, ROOT), "utf8");
const listed = [...repositoryFile("docs/developers/llms.txt").matchAll(/\]\((\/[^)]+)\)/g)].map(
  (found) => found[1] as string,
);

const ask = (path: string, method = "GET") =>
  offlineApp().request(path, { method }, { incoming: { socket: { remoteAddress: "192.0.2.1" } } });

describe("discovery", () => {
  it("answers llms.txt as text", async () => {
    const answer = await ask("/llms.txt");
    expect([answer.status, answer.headers.get("content-type")]).toEqual([200, "text/plain; charset=utf-8"]);
    expect(await answer.text()).toBe(repositoryFile("docs/developers/llms.txt"));
  });

  it.each(listed)("answers the listed page %s with its own content", async (path) => {
    const source = path.endsWith("openapi.json") ? "apps/api/openapi/v1.json" : path.slice(1);
    const answer = await ask(path);
    expect(answer.status).toBe(200);
    expect(await answer.text()).toBe(repositoryFile(source));
  });

  it.each(["/docs/developers/other.md", "/docs/developers/", "/docs/perf/baseline.md"])(
    "serves nothing else under %s",
    async (path) => {
      expect((await ask(path)).status).toBe(404);
    },
  );
});

describe("server.json", () => {
  const server = JSON.parse(repositoryFile("docs/developers/server.json"));

  it("names the server, its repository and the release version, with no website", () => {
    expect(server.name).toBe("io.github.shoutory/shoutory");
    expect(server.description.length).toBeLessThanOrEqual(100);
    expect(server.version).toBe(JSON.parse(repositoryFile("package.json")).version);
    expect(server.repository).toEqual({ url: "https://github.com/shoutory/shoutory", source: "github" });
    expect(server.websiteUrl).toBeUndefined();
  });

  it("has one remote at /mcp whose one variable is the address", () => {
    expect(server.remotes).toHaveLength(1);
    const [remote] = server.remotes;
    expect([remote.type, remote.url]).toEqual(["streamable-http", "https://{address}/mcp"]);
    expect(Object.keys(remote.variables)).toEqual(["address"]);
  });

  it("has its version kept by the release tool", () => {
    const entries = [
      "docs/developers/server.json",
      "integrations/claude-plugin/.claude-plugin/plugin.json",
    ].map((path) => ({ type: "json", path, jsonpath: "$.version" }));
    for (const file of ["release-please-config.json", "release-please-config.beta.json"]) {
      expect(JSON.parse(repositoryFile(file)).packages["."]["extra-files"]).toEqual(entries);
    }
  });
});
