import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { makeCertificates } from "../support/webhook-receiver.js";

const root = fileURLToPath(new URL("../../../..", import.meta.url));
const folder = mkdtempSync(join(tmpdir(), "sdk-tls-"));
const authority = join(folder, "ca.pem");
const seen: (string | undefined)[] = [];
let server: Server;
let address: string;

beforeAll(async () => {
  execFileSync("pnpm", ["exec", "tsc", "-b", "packages/sdk-node"], {
    cwd: root,
    shell: process.platform === "win32",
  });
  const certificates = makeCertificates();
  writeFileSync(authority, certificates.ca);
  server = createServer(certificates.of("localhost"), (request, response) => {
    seen.push(request.headers.authorization);
    response.writeHead(200, { "content-type": "application/json" }).end('{"data":{}}');
  });
  certificates.remove();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  address = `https://localhost:${(server.address() as AddressInfo).port}`;
}, 60_000);
beforeEach(() => {
  seen.length = 0;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  rmSync(folder, { recursive: true, force: true });
});

// A process of its own, since Node reads the extra authorities when it starts.
const PROGRAM = `
import { Shoutory, ShoutoryError } from "./packages/sdk-node/dist/index.js";
const client = new Shoutory({ server: process.argv[1], apiKey: "sk-canary1", timeoutMs: 5000 });
try {
  await client.getMe();
} catch (error) {
  process.exit(error instanceof ShoutoryError ? 3 : 1);
}
`;

async function exitOf(extra: NodeJS.ProcessEnv): Promise<unknown> {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  if (!extra.NODE_EXTRA_CA_CERTS) delete env.NODE_EXTRA_CA_CERTS;
  const args = ["--input-type=module", "-e", PROGRAM, address];
  const child = spawn(process.execPath, args, { cwd: root, env, stdio: "inherit" });
  return (await once(child, "close"))[0];
}

it("completes a call over TLS when the authority is trusted", async () => {
  expect(await exitOf({ NODE_EXTRA_CA_CERTS: authority })).toBe(0);
  expect(seen).toEqual(["Bearer sk-canary1"]);
}, 30_000);

it("sends nothing to a certificate that is not trusted", async () => {
  expect(await exitOf({})).toBe(3);
  expect(seen).toEqual([]);
}, 30_000);
