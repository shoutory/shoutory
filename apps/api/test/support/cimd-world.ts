import { channel } from "node:diagnostics_channel";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { type EgressRequest, type EgressResponse, egressFetch } from "@shoutory/provider-sdk/egress";
import { createOperatorPolicy } from "@shoutory/provider-sdk/egress/policy";
import { expect } from "vitest";
import { ORIGIN } from "../integration/auth/harness.js";
import { type OAuthWorld, pkce, queryOf } from "./oauth-world.js";

export const LOOPBACK = "http://127.0.0.1/callback";
let hostNo = 0;
/** A client_id URL on a host no other case used, so the per-host bucket never couples two cases. */
export const freshClientId = (path = "/oauth/client.json"): string =>
  `https://app-${++hostNo}.example.test${path}`;

export type Doc = Record<string, unknown>;
export const documentOf = (clientId: string, over: Doc = {}): Doc => ({
  client_id: clientId,
  client_name: "Fixture app",
  redirect_uris: [LOOPBACK],
  token_endpoint_auth_method: "none",
  grant_types: ["authorization_code"],
  response_types: ["code"],
  ...over,
});

const bytes = (text: string) => new TextEncoder().encode(text);
export interface Served {
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly body: string;
}
export const jsonAnswer = (doc: unknown, headers: Record<string, string> = {}): Served => ({
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(doc),
});

/** Documents by URL, and every request that reached the fetch; no network is touched. */
export class Scripted {
  readonly served = new Map<string, Served>();
  readonly calls: string[] = [];
  readonly fetch = async (request: EgressRequest): Promise<EgressResponse> => {
    this.calls.push(request.url);
    const answer = this.served.get(request.url);
    const { url } = request;
    if (!answer) return { status: 404, headers: {}, body: bytes("not found"), url };
    return { status: answer.status ?? 200, headers: answer.headers ?? {}, body: bytes(answer.body), url };
  };
  put(url: string, served: Served): void {
    this.served.set(url, served);
  }
  callsTo(url: string): number {
    return this.calls.filter((call) => call === url).length;
  }
}

const sockets = channel("net.client.socket");
/**
 * Counts the connections this process completes while the body runs. A client socket object is created before its
 * name is looked up, so the object is no proof of a connection: only one that reaches the connected state is counted.
 */
export async function connectionsMadeBy(body: () => Promise<void>): Promise<number> {
  let made = 0;
  const watch = (message: unknown) => {
    const { socket } = message as { socket: Socket };
    socket.once("connect", () => {
      made += 1;
    });
  };
  sockets.subscribe(watch);
  try {
    await body();
  } finally {
    sockets.unsubscribe(watch);
  }
  return made;
}

/** The real egress client under the real operator rules (HTTPS, port 443, no private range) with a resolver the test sets. */
export const realEgress = (answers: Record<string, string[]>) => {
  const operator = createOperatorPolicy({
    allowCidrs: [],
    lookup: async (host) => {
      const found = answers[host];
      if (!found) throw new Error("no such name");
      return found.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
    },
  });
  return (request: EgressRequest) => egressFetch(request, { request: { kind: "user_url" }, operator });
};

export interface Origin {
  readonly server: Server;
  readonly hits: string[];
  readonly written: { bytes: number };
  readonly fetch: (request: EgressRequest) => Promise<EgressResponse>;
  close(): Promise<void>;
}
type Handler = (request: IncomingMessage, response: ServerResponse, origin: Origin) => void;

/**
 * A real HTTP server on the loopback address and the real egress client pointed at it: the client_id keeps its HTTPS
 * address and the request is sent to the server over plain HTTP, so size, time and redirect rules run for real.
 */
export async function startOrigin(handlers: Record<string, Handler>): Promise<Origin> {
  const hits: string[] = [];
  const written = { bytes: 0 };
  const server = createServer((request, response) => {
    hits.push(request.url ?? "");
    const handler = handlers[request.url ?? ""];
    if (handler) handler(request, response, origin);
    else response.writeHead(404).end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as AddressInfo).port;
  const operator = createOperatorPolicy({
    allowCidrs: ["127.0.0.0/8"],
    ports: [port],
    schemes: ["http:"],
    lookup: async () => [{ address: "127.0.0.1", family: 4 }],
  });
  const origin: Origin = {
    server,
    hits,
    written,
    fetch: (request) => {
      const url = new URL(request.url);
      return egressFetch(
        { ...request, url: `http://127.0.0.1:${port}${url.pathname}${url.search}` },
        { request: { kind: "user_url" }, operator },
      );
    },
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
  return origin;
}

export type Peer = { incoming: { socket: { remoteAddress: string } } };
export const peerOf = (n: number): Peer => ({ incoming: { socket: { remoteAddress: `203.0.113.${n}` } } });
let peerNo = 0;
export const freshPeer = (): Peer => peerOf((++peerNo % 250) + 1);

export interface AuthorizeUrlOptions {
  readonly redirect?: string;
  readonly peer?: Peer;
  readonly challenge?: string;
}
/** The authorization request of a signed-in member for a client_id URL; the answer is the library's redirect. */
export function authorizeUrl(
  w: OAuthWorld,
  cookie: string,
  clientId: string,
  o: AuthorizeUrlOptions = {},
): Promise<Response> {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: o.redirect ?? LOOPBACK,
    scope: "posts:read",
    state: "state-cimd-test-1",
    code_challenge_method: "S256",
    code_challenge: o.challenge ?? pkce().challenge,
    resource: `${ORIGIN}/api/v1`,
  });
  return Promise.resolve(
    w.fx.app.request(`/api/auth/oauth2/authorize?${query}`, { headers: { cookie } }, o.peer ?? freshPeer()),
  );
}

/** True when the request ended at the consent page: the client was resolved, its redirect matched and nothing refused it. */
export const reachedConsent = (answer: Response): boolean =>
  answer.status === 302 &&
  new URL(answer.headers.get("location") ?? "/", ORIGIN).pathname === "/oauth/consent" &&
  queryOf(answer).includes("sig=");

export const textOf = async (answer: Response): Promise<string> =>
  `${await answer.clone().text()}\n${answer.headers.get("location") ?? ""}`;

/** Runs a valid document once and proves the client resolves; every refusal case starts from this proof. */
export function control(w: OAuthWorld, scripted: Scripted): () => Promise<void> {
  let proven: Promise<void> | undefined;
  return () => {
    proven ??= (async () => {
      const id = freshClientId("/oauth/control.json");
      scripted.put(id, jsonAnswer(documentOf(id)));
      expect(reachedConsent(await authorizeUrl(w, w.owner.cookie, id))).toBe(true);
    })();
    return proven;
  };
}

export const clientRows = (w: OAuthWorld) =>
  w.fx.admin(
    async (a) => (await a.query("SELECT count(*)::int AS n FROM auth.oauth_client")).rows[0].n as number,
  );
interface AuditRow {
  actor_ref: string;
  metadata: Record<string, unknown>;
  has_ip: boolean;
}
export const auditRows = (w: OAuthWorld, action: string) =>
  w.fx.admin(
    async (a) =>
      (
        await a.query(
          `SELECT actor_ref, metadata, ip_hmac IS NOT NULL AS has_ip FROM app.audit_logs
            WHERE action = $1 ORDER BY at, id`,
          [action],
        )
      ).rows as AuditRow[],
  );
interface ClientRow {
  client_id: string;
  name: string | null;
  uri: string | null;
  registration_kind: string;
  reference_id: string | null;
  client_secret: string | null;
  token_endpoint_auth_method: string | null;
  redirect_uris: string[];
  application_type: string | null;
  grant_types: string[] | null;
}
export const clientRow = (w: OAuthWorld, clientId: string) =>
  w.fx.admin(
    async (a) =>
      (
        await a.query(
          `SELECT client_id, name, uri, registration_kind, reference_id, client_secret, token_endpoint_auth_method,
                  redirect_uris, application_type, grant_types FROM auth.oauth_client WHERE client_id = $1`,
          [clientId],
        )
      ).rows[0] as ClientRow | undefined,
  );
