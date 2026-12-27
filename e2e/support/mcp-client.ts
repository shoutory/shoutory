// An agent's client, in a process of its own: the official MCP client, told what to do by JSON lines on stdin and
// answering by JSON lines on stdout. It is a native app that names itself by a metadata document, takes its callback on
// the loopback and asks the person to authorize in their browser. It imports nothing from the repository, so Node runs
// this file as it is. Arguments: the app's origin, the document's address and the callback address.
import dns from "node:dns";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import {
  Client,
  type OAuthClientInformationMixed,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type OAuthTokens,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from "@modelcontextprotocol/client";

const [origin = "", metadataUrl = "", redirectUrl = ""] = process.argv.slice(2);
const say = (line: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(line)}\n`);

// The stack is on this computer and answers to names no resolver knows.
const resolve = dns.lookup;
dns.lookup = ((host: string, options: unknown, done?: unknown) => {
  const local = host.endsWith(".test") ? "127.0.0.1" : host;
  return (resolve as (...args: unknown[]) => unknown)(local, options, done);
}) as typeof dns.lookup;

let arrived: (params: URLSearchParams) => void = () => undefined;
let callback = new Promise<URLSearchParams>((done) => {
  arrived = done;
});

createServer((request, response) => {
  const url = new URL(request.url ?? "/", redirectUrl);
  if (url.pathname !== new URL(redirectUrl).pathname) {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { "content-type": "text/html" }).end("<title>Back in the app</title>");
  arrived(url.searchParams);
}).listen(Number(new URL(redirectUrl).port), "127.0.0.1");

const kept: {
  client?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  discovery?: OAuthDiscoveryState;
  verifier: string;
  state: string;
} = { verifier: "", state: "" };

const provider: OAuthClientProvider = {
  redirectUrl,
  clientMetadataUrl: metadataUrl,
  clientMetadata: { client_name: "Journey assistant", redirect_uris: [redirectUrl] },
  state: () => {
    kept.state = crypto.randomUUID();
    return kept.state;
  },
  clientInformation: () => kept.client,
  saveClientInformation: (client) => {
    kept.client = client;
  },
  tokens: () => kept.tokens,
  saveTokens: (tokens) => {
    kept.tokens = tokens;
  },
  saveDiscoveryState: (discovery) => {
    kept.discovery = discovery;
  },
  discoveryState: () => kept.discovery,
  redirectToAuthorization: (url) => {
    say({ authorize: url.href });
  },
  saveCodeVerifier: (verifier) => {
    kept.verifier = verifier;
  },
  codeVerifier: () => kept.verifier,
};

// What the server refused since the last command, and whether the next tool answer is to be lost on its way back.
let challenges: string[] = [];
let loseNext = false;

async function watched(input: string | URL, init?: RequestInit): Promise<Response> {
  const response = await fetch(input, init);
  const challenge = response.headers.get("www-authenticate");
  if (response.status === 403 && challenge) challenges.push(challenge);
  if (loseNext && String(init?.body ?? "").includes('"method":"tools/call"')) {
    loseNext = false;
    await response.arrayBuffer();
    throw new TypeError("the answer was lost on its way back");
  }
  return response;
}

const client = new Client({ name: "journey-assistant", version: "1.0.0" });
const newTransport = () =>
  new StreamableHTTPClientTransport(new URL("/mcp", origin), { authProvider: provider, fetch: watched });
let transport = newTransport();

// The person has answered in the browser. A refusal comes back with no code, and finishing it throws.
async function finishAuthorization(): Promise<void> {
  const params = await callback;
  callback = new Promise<URLSearchParams>((done) => {
    arrived = done;
  });
  if (params.get("state") !== kept.state) throw new Error("the callback names another state");
  await transport.finishAuth(params);
}

async function connect(): Promise<void> {
  try {
    await client.connect(transport);
  } catch (error) {
    if (!(error instanceof UnauthorizedError)) throw error;
    await finishAuthorization();
    transport = newTransport();
    await client.connect(transport);
  }
}

// A call that asked the person for more is made again once they have answered. An answer that still does not cover the
// call ends it: what was asked for is finished, so no request is left open for the next call.
async function authorized<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof UnauthorizedError)) throw error;
    await finishAuthorization();
  }
  try {
    return await run();
  } catch (error) {
    if (error instanceof UnauthorizedError) await finishAuthorization();
    throw error;
  }
}

interface Command {
  readonly id: number;
  readonly op: "connect" | "list" | "call";
  readonly tool?: string;
  readonly args?: Record<string, unknown>;
  readonly loseAnswer?: boolean;
}

async function answer(command: Command): Promise<unknown> {
  if (command.op === "connect") return connect();
  if (command.op === "list") return authorized(() => client.listTools());
  loseNext = command.loseAnswer === true;
  const name = command.tool ?? "";
  return authorized(() => client.callTool({ name, arguments: command.args ?? {} }));
}

for await (const line of createInterface({ input: process.stdin })) {
  const command = JSON.parse(line) as Command;
  challenges = [];
  try {
    const value = await answer(command);
    say({ id: command.id, value: value ?? null, challenges });
  } catch (error) {
    say({ id: command.id, error: error instanceof Error ? error.message : String(error), challenges });
  }
}
process.exit(0);
