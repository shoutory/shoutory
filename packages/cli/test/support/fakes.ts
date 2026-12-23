import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Session } from "../../src/auth/refresh.js";

export interface Sent {
  readonly method: string;
  readonly url: string;
  readonly headers: Headers;
  readonly body: string;
  readonly redirect: string | undefined;
}

/** A transport that answers from the test and keeps what was sent. */
export function fakeTransport(answer: (sent: Sent) => Response | Promise<Response>) {
  const requests: Sent[] = [];
  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const sent: Sent = {
      method: request.method,
      url: request.url,
      headers: request.headers,
      body: await request.text(),
      redirect: init?.redirect,
    };
    requests.push(sent);
    return answer(sent);
  };
  return { transport, requests };
}

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  Response.json(body, { status, headers });

export const temporaryDirectory = (): Promise<string> => mkdtemp(join(tmpdir(), "shoutory-cli-"));

export const removeDirectory = (directory: string): Promise<void> =>
  rm(directory, { recursive: true, force: true });

/** Every file under a directory, as one text, to show that a secret is in none of them. */
export async function everyFile(directory: string): Promise<string> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile());
  const texts = await Promise.all(files.map((entry) => readFile(join(entry.parentPath, entry.name), "utf8")));
  return texts.join("\n");
}

/** A session whose clock only moves when something sleeps. */
export function fakeSession(home: string, overrides: Partial<Session> = {}): Session {
  let time = 1_000_000;
  return {
    env: { XDG_CONFIG_HOME: join(home, "config") },
    platform: "linux",
    home,
    run: () => Promise.resolve({ code: 0, stdout: "" }),
    transport: () => Promise.reject(new Error("no request was expected")),
    now: () => time,
    sleep: async (milliseconds) => {
      time += milliseconds;
      await new Promise((resolve) => setImmediate(resolve));
    },
    ...overrides,
  };
}

/** A real server on this computer, to see what reaches another origin. */
export async function localServer(status: number, headers: Record<string, string> = {}) {
  const received: IncomingHttpHeaders[] = [];
  const server = createServer((request, response) => {
    received.push(request.headers);
    request.resume();
    response.writeHead(status, headers).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return { url: `http://127.0.0.1:${port}`, received, close };
}
