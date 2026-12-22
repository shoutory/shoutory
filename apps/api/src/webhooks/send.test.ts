import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import net, { type AddressInfo } from "node:net";
import { type EgressPolicy, egressFetch } from "@shoutory/provider-sdk/egress";
import { EgressError } from "@shoutory/provider-sdk/egress/errors";
import { createOperatorPolicy, type OperatorPolicy } from "@shoutory/provider-sdk/egress/policy";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { sendWebhook as sendOver } from "./send.js";

const sendWebhook = (policy: EgressPolicy, request: Parameters<typeof sendOver>[1]) =>
  sendOver((req) => egressFetch(req, policy), request);

// One attempt through the egress client, against a real server on the loopback interface that the operator policy of
// the test allows; a name the test resolves as it likes stands in for the receiver's host.
type Handler = (request: IncomingMessage, response: ServerResponse) => void;
let handler: Handler = (_request, response) => response.end();
let seen = 0;
let port = 0;
const server = createServer((request, response) => {
  seen += 1;
  handler(request, response);
});
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
afterEach(() => {
  seen = 0;
  vi.restoreAllMocks();
});

const policyFor = (answer: string[]): { request: { kind: "user_url" }; operator: OperatorPolicy } => ({
  request: { kind: "user_url" },
  operator: createOperatorPolicy({
    allowCidrs: ["127.0.0.0/8"],
    ports: [port],
    schemes: ["http:"],
    lookup: async () => answer.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })),
  }),
});
const send = (answer: string[], path = "/in") =>
  sendWebhook(policyFor(answer), {
    url: `http://receiver.example.test:${port}${path}`,
    body: '{"type":"webhook.test"}',
    headers: { "content-type": "application/json" },
  });

describe("the one attempt of the test event", () => {
  it("never follows a redirect: it is one request, shown with its status and the target host", async () => {
    handler = (_request, response) => {
      response.writeHead(302, { location: "https://internal.example.test/steal" }).end();
    };
    const attempt = await send(["127.0.0.1"]);
    expect([attempt.class, attempt.status, attempt.locationHost, seen]).toEqual([
      "redirect",
      302,
      "internal.example.test",
      1,
    ]);
  });

  it.each([
    ["a loopback address with a live listener, which no socket may reach", ["127.0.0.1"]],
    ["a private address", ["10.0.0.7"]],
    ["the metadata address", ["169.254.169.254"]],
    ["a mapped loopback", ["::ffff:7f00:1"]],
    ["a NAT64 private address", ["64:ff9b::a00:1"]],
    ["a 6to4 private address", ["2002:a00:1::"]],
    ["a public and a private address together", ["93.184.216.34", "10.0.0.7"]],
  ])("ends blocked with no socket opened when the name now resolves to %s", async (_name, answer) => {
    const attempt = await sendWebhook(
      {
        request: { kind: "user_url" },
        operator: createOperatorPolicy({
          allowCidrs: [],
          ports: [port],
          schemes: ["http:"],
          lookup: async () => answer.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })),
        }),
      },
      { url: `http://rebound.example.test:${port}/in`, body: "{}", headers: {} },
    );
    expect([attempt.class, seen]).toEqual(["blocked", 0]);
  });
});

describe("what is read of the answer", () => {
  // The receiver took the event when it answered 2xx, however much it then says.
  it.each([
    [200, "delivered"],
    [404, "client_error"],
    [500, "server_error"],
  ])("reads at most 64 KiB of a %s answer and shows it as %s with no excerpt", async (status, expected) => {
    handler = (_request, response) => {
      response.writeHead(status, { "content-type": "text/plain" });
      response.end("x".repeat(256 * 1024));
    };
    const attempt = await send(["127.0.0.1"]);
    expect([attempt.class, attempt.status, attempt.excerpt]).toEqual([expected, status, ""]);
  });

  it("keeps an excerpt of at most 2 KiB and drops credentials from it", async () => {
    handler = (_request, response) => {
      response.writeHead(400, { "content-type": "text/plain" });
      response.end(`bad request authorization: Bearer excerpt-canary-token-1 ${"y".repeat(8000)}`);
    };
    const attempt = await send(["127.0.0.1"]);
    expect([attempt.class, attempt.status]).toEqual(["client_error", 400]);
    expect(attempt.excerpt.length).toBeLessThanOrEqual(2048);
    expect(attempt.excerpt).not.toContain("excerpt-canary-token-1");
  });

  // The excerpt is stored as text: a NUL or a half character there would fail the write and send the event again.
  it.each([
    ["a NUL", Buffer.from("be\u0000fore"), "before"],
    ["a character the cut splits", Buffer.from(`a${"é".repeat(1500)}`), `a${"é".repeat(1023)}`],
    ["bytes that are no UTF-8", Buffer.alloc(3000, 0xff), "\ufffd".repeat(682)],
  ])("keeps at most 2 KiB of valid text of an answer with %s", async (_name, answer, kept) => {
    handler = (_request, response) => response.writeHead(400).end(answer);
    const attempt = await send(["127.0.0.1"]);
    expect(attempt.excerpt).toBe(kept);
  });

  it.each([
    [200, "delivered"],
    [204, "delivered"],
    [404, "client_error"],
    [429, "client_error"],
    [500, "server_error"],
    [503, "server_error"],
  ])("answers %s as %s with its status code", async (status, expected) => {
    handler = (_request, response) => response.writeHead(status).end();
    const attempt = await send(["127.0.0.1"]);
    expect([attempt.class, attempt.status]).toEqual([expected, status]);
  });

  // The code is stored in a column that holds 100 to 599 only; another one would fail the write of the attempt.
  it("keeps no status code of an answer outside 100 to 599", async () => {
    handler = (_request, response) => response.writeHead(999).end();
    const attempt = await send(["127.0.0.1"]);
    expect([attempt.class, attempt.status]).toEqual(["server_error", undefined]);
  });
});

describe("what the egress client reports as a failure", () => {
  it.each([
    ["timeout", "timeout"],
    ["connect_timeout", "timeout"],
    ["tls", "tls"],
    ["size_exceeded", "too_large"],
  ] as const)("shows a %s failure as %s, with no status and no excerpt", async (cls, expected) => {
    const attempt = await sendOver(
      () => Promise.reject(new EgressError({ class: cls, host: "receiver.example.test" })),
      { url: "https://receiver.example.test/in", body: "{}", headers: {} },
    );
    expect(attempt).toEqual({ class: expected, excerpt: "" });
  });
});

describe("what is shown when nothing answers", () => {
  it("answers a refused connection and an unresolvable name as their own classes", async () => {
    const closed = await new Promise<number>((resolve) => {
      const probe = net.createServer().listen(0, "127.0.0.1", () => {
        const { port: free } = probe.address() as AddressInfo;
        probe.close(() => resolve(free));
      });
    });
    const refused = await sendWebhook(
      {
        ...policyFor(["127.0.0.1"]),
        operator: createOperatorPolicy({
          allowCidrs: ["127.0.0.0/8"],
          ports: [closed],
          schemes: ["http:"],
          lookup: async () => [{ address: "127.0.0.1", family: 4 }],
        }),
      },
      { url: `http://receiver.example.test:${closed}/in`, body: "{}", headers: {} },
    );
    const unresolved = await sendWebhook(
      {
        request: { kind: "user_url" },
        operator: createOperatorPolicy({
          allowCidrs: [],
          ports: [port],
          schemes: ["http:"],
          lookup: async () => {
            throw Object.assign(new Error("none"), { code: "ENOTFOUND" });
          },
        }),
      },
      { url: `http://gone.example.test:${port}/in`, body: "{}", headers: {} },
    );
    expect([refused.class, unresolved.class]).toEqual(["refused", "dns"]);
  });
});
