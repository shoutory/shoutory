import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { egressFetch } from "@shoutory/provider-sdk/egress";
import { createOperatorPolicy } from "@shoutory/provider-sdk/egress/policy";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "../../src/logging/logger.js";
import { sendToTarget } from "../../src/notify/targets/send.js";

// The delivery's real client under the target policy, against a local simulator: the operator allows the simulator's
// address and nothing else. Each way a delivery can be refused or fail comes back as its closed cause.
type Handler = (req: IncomingMessage, res: ServerResponse) => void;
const HOST = "hooks.slack.test";
let server: Server;
let port = 0;
let handler: Handler = (_req, res) => res.end("ok");
let resolvesTo = "127.0.0.1";

beforeEach(async () => {
  handler = (_req, res) => res.end("ok");
  resolvesTo = "127.0.0.1";
  server = createServer((req, res) => handler(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const send = (host: string) => {
  const operator = createOperatorPolicy({
    allowCidrs: ["127.0.0.1/32"],
    ports: [port],
    schemes: ["http:"],
    lookup: async () => [{ address: resolvesTo, family: 4 as const }],
  });
  const request = { kind: "provider", egressHosts: [HOST] } as const;
  return sendToTarget(
    (req) => egressFetch(req, { request, operator }),
    "slack",
    `http://${host}:${port}/services/T0000TEST/B0000TEST/egress-hook`,
    "text",
    { logger: createLogger({ secrets: [], stream: { write: () => undefined } }) },
  );
};
const failed = (cause: string, retry: boolean) => ({ result: "failed", cause, retry });

describe("a delivery through the real egress client", () => {
  it("is sent when the host is the kind's own and the address is allowed", async () => {
    expect(await send(HOST)).toEqual({ result: "sent" });
  });

  it.each([
    ["a host that is not on the kind's list", () => send("other.test"), failed("blocked_address", false)],
    [
      "a name that resolves to a private address after it was saved",
      () => {
        resolvesTo = "10.0.0.5";
        return send(HOST);
      },
      failed("blocked_address", false),
    ],
  ])("refuses %s", async (_name, run, expected) => {
    expect(await run()).toEqual(expected);
  });

  it("refuses a redirect and never asks the next host", async () => {
    let asked = 0;
    handler = (_req, res) => {
      asked += 1;
      res.writeHead(302, { location: `http://elsewhere.test:${port}/next` }).end();
    };
    expect(await send(HOST)).toEqual(failed("redirect_refused", false));
    expect(asked).toBe(1);
  });

  it("stops an answer over 64 KiB", async () => {
    handler = (_req, res) => res.end(Buffer.alloc(65_537, 1));
    expect(await send(HOST)).toEqual(failed("size_exceeded", false));
  });

  it("gives up on a reply that does not come within ten seconds", async () => {
    handler = () => undefined;
    expect(await send(HOST)).toEqual(failed("timeout", true));
  }, 20_000);
});
