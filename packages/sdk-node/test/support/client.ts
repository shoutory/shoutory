import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: Buffer;
}

export type Reply =
  | { status: number; body?: unknown; text?: string; headers?: Record<string, string> }
  | "drop"
  | "cut"
  | "drip"
  | "hang";

export interface Failure extends Error {
  status?: number;
  code?: string;
  requestId?: string;
  details?: unknown;
  idempotencyKey?: string;
  outcome?: string;
}

export type Method = (input?: unknown, options?: unknown) => Promise<unknown>;
export type Client = Record<string, Method>;

// Held in a variable so that the tests load while the package is still to be written.
const ENTRY = "../../src/index.js";

export async function clientFor(server: string, apiKey = "sk-canary1", timeoutMs?: number): Promise<Client> {
  const { Shoutory } = (await import(ENTRY)) as { Shoutory: new (options: unknown) => Client };
  return new Shoutory({ server, apiKey, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
}

export function call(client: Client, name: string, input?: unknown, options?: unknown): Promise<unknown> {
  const method = client[name];
  if (typeof method !== "function") throw new Error(`the client has no method ${name}`);
  return method.call(client, input, options);
}

export async function failureOf(run: Promise<unknown>): Promise<Failure> {
  try {
    await run;
  } catch (error) {
    return error as Failure;
  }
  throw new Error("the call did not fail");
}

export function refusal(status: number, reason?: string, headers: Record<string, string> = {}): Reply {
  const details = reason === undefined ? undefined : { reason };
  return { status, headers, body: { error: { code: "refused", message: "no", details, requestId: "r-1" } } };
}

function send(response: ServerResponse, reply: Reply): void {
  if (reply === "hang") return;
  if (reply === "drop") {
    response.destroy();
    return;
  }
  if (reply === "cut") {
    response.writeHead(201, { "content-type": "application/json", "content-length": "100" });
    response.write('{"data"', () => response.destroy());
    return;
  }
  if (reply === "drip") {
    // One byte at a time and never finished: each read succeeds, the answer never ends.
    response.writeHead(201, { "content-type": "application/json" });
    const timer = setInterval(() => response.write(" "), 100);
    response.on("close", () => clearInterval(timer));
    return;
  }
  const text = reply.text ?? (reply.body === undefined ? "" : JSON.stringify(reply.body));
  response.writeHead(reply.status, { "content-type": "application/json", ...reply.headers });
  response.end(text);
}

export interface Recorder {
  url: string;
  seen: Seen[];
  close: () => Promise<void>;
}

/** A local server that answers with the replies in order; the last one repeats. */
export async function recorder(...replies: Reply[]): Promise<Recorder> {
  const seen: Seen[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const { method = "", url = "", headers } = request;
    seen.push({ method, url, headers, body: Buffer.concat(chunks) });
    send(response, replies[seen.length - 1] ?? replies.at(-1) ?? { status: 200, body: { data: {} } });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  const close = () =>
    new Promise<void>((done) => {
      server.closeAllConnections();
      server.close(() => done());
    });
  return { url: `http://127.0.0.1:${port}`, seen, close };
}
