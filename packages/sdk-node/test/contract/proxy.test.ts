import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, expect, it } from "vitest";
import { type Recorder, recorder } from "../support/client.js";

const root = fileURLToPath(new URL("../../../..", import.meta.url));
const open: Recorder[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((server) => server.close()));
});
beforeAll(() => {
  execFileSync("pnpm", ["exec", "tsc", "-b", "packages/sdk-node"], {
    cwd: root,
    shell: process.platform === "win32",
  });
}, 60_000);

async function serve(): Promise<Recorder> {
  const server = await recorder({ status: 200, body: { data: {} } });
  open.push(server);
  return server;
}

// A process of its own, since Node reads the proxy settings when it starts.
const PROGRAM = `
import { Shoutory } from "./packages/sdk-node/dist/index.js";
const [server, storage] = process.argv.slice(1);
const client = new Shoutory({ server, apiKey: "sk-canary1", timeoutMs: 5000 });
await client.getMe();
await client.upload({ url: storage + "/file", headers: {} }, new Uint8Array([1]));
await client.upload({ url: "/api/v1/upload", headers: {} }, new Blob([new Uint8Array([2])]));
`;

it("sends nothing of a plain http call or upload to a proxy the environment names", async () => {
  const proxy = await serve();
  const server = await serve();
  const storage = await serve();
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_USE_ENV_PROXY: "1", HTTP_PROXY: proxy.url };
  for (const name of ["NO_PROXY", "no_proxy", "http_proxy"]) delete env[name];
  const child = spawn(process.execPath, ["--input-type=module", "-e", PROGRAM, server.url, storage.url], {
    cwd: root,
    env,
    stdio: "inherit",
  });
  const [code] = await once(child, "close");
  expect(proxy.seen).toEqual([]);
  expect(code).toBe(0);
  expect(server.seen.map((seen) => [seen.url, ...seen.body])).toEqual([
    ["/api/v1/me"],
    ["/api/v1/upload", 2],
  ]);
  expect(storage.seen.map((seen) => [seen.url, ...seen.body])).toEqual([["/file", 1]]);
}, 30_000);
