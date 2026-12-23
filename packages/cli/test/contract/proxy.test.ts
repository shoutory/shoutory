import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../..", import.meta.url));
const open: Server[] = [];
afterEach(() => {
  for (const server of open.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});
beforeAll(() => {
  execFileSync("pnpm", ["exec", "tsc", "-b", "packages/cli"], {
    cwd: root,
    shell: process.platform === "win32",
  });
}, 60_000);

async function serve() {
  const seen: string[] = [];
  const server = createServer((request, response) => {
    seen.push(`${request.method} ${request.url}`);
    request.resume();
    response.end("{}");
  });
  // A proxy is also asked to open tunnels.
  server.on("connect", (request, socket) => {
    seen.push(`CONNECT ${request.url}`);
    socket.destroy();
  });
  open.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

// A process of its own, since Node reads the proxy settings when it starts.
const PROGRAM = `
const { systemTransport } = await import("./packages/cli/dist/http.js");
const [server] = process.argv.slice(1);
const headers = { authorization: "Bearer sk-canary1" };
await (await systemTransport(server + "/api/v1/me", { headers })).text();
await (await systemTransport(server + "/upload", { method: "PUT", body: new Uint8Array([1]) })).text();
`;

it("S sends nothing of a plain http call or upload to a proxy the environment names", async () => {
  const proxy = await serve();
  const server = await serve();
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_USE_ENV_PROXY: "1", HTTP_PROXY: proxy.url };
  for (const name of ["NO_PROXY", "no_proxy", "http_proxy"]) delete env[name];
  const child = spawn(process.execPath, ["--input-type=module", "-e", PROGRAM, server.url], {
    cwd: root,
    env,
    stdio: "inherit",
  });
  const [code] = await once(child, "close");
  expect(proxy.seen).toEqual([]);
  expect([code, server.seen]).toEqual([0, ["GET /api/v1/me", "PUT /upload"]]);
}, 30_000);
