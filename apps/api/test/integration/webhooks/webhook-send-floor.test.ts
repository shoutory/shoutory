import { createHmac } from "node:crypto";
import tls from "node:tls";
import { closeEgress, egressFetch } from "@shoutory/provider-sdk/egress";
import { createOperatorPolicy, type OperatorPolicy } from "@shoutory/provider-sdk/egress/policy";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { World } from "../../support/public-posts-world.js";
import {
  type Certificates,
  makeCertificates,
  type Receiver,
  startReceiver,
} from "../../support/webhook-receiver.js";
import {
  dropEndpoints,
  makeEndpoint,
  post,
  startWebhookWorld,
  workerOf,
} from "../../support/webhook-world.js";

// Delivery through the real egress client to a TLS receiver on the loopback address: what is signed is what arrives,
// the certificate is checked against the host name, and an address that is not allowed when it is sent is not reached.
const HOST = "hooks.example.test";
let w: World;
let certificates: Certificates;
let receiver: Receiver;
let misnamed: Receiver;
let trusted: string[];
let answers: string[] = ["127.0.0.1"];
const policies: OperatorPolicy[] = [];

beforeAll(async () => {
  certificates = makeCertificates();
  trusted = tls.getCACertificates("default");
  tls.setDefaultCACertificates([...trusted, certificates.ca]);
  receiver = await startReceiver(certificates.of(HOST));
  misnamed = await startReceiver(certificates.of("other.example.test"));
  ({ w } = await startWebhookWorld());
}, 120_000);
afterAll(async () => {
  tls.setDefaultCACertificates(trusted);
  await Promise.all(policies.map((policy) => closeEgress(policy)));
  await Promise.all([receiver.close(), misnamed.close()]);
  certificates.remove();
  await w.fx.close();
});
beforeEach(async () => {
  await dropEndpoints(w);
  receiver.received.length = 0;
  misnamed.received.length = 0;
  receiver.answer = { status: 200, headers: {} };
  answers = ["127.0.0.1"];
});

// A policy and a connection pool of its own for each test; loopback is allowed so that the receiver can be reached.
function realWorker(limitMs?: number) {
  const limits: (number | undefined)[] = [];
  const lookup = async () =>
    answers.map((address) => ({ address, family: address.includes(":") ? (6 as const) : (4 as const) }));
  const operator = createOperatorPolicy({
    allowCidrs: ["127.0.0.0/8"],
    ports: [443, receiver.port, misnamed.port],
    lookup,
  });
  policies.push(operator);
  const request = { kind: "user_url" } as const;
  const worker = workerOf(w, {
    fetch: (sent) => {
      limits.push(sent.timeoutMs);
      const limited = limitMs === undefined ? sent : { ...sent, timeoutMs: limitMs };
      return egressFetch(limited, { request, operator });
    },
    lookup,
    allows: operator.allows,
  });
  return { ...worker, limits };
}

// The address is stored after the save-time check, as a name or a record that changed since would leave it.
async function endpointAt(url: string) {
  const made = await makeEndpoint(w);
  await w.fx.admin((a) => a.query("UPDATE app.webhook_endpoints SET url = $2 WHERE id = $1", [made.id, url]));
  return made;
}
async function sendOne() {
  const worker = realWorker();
  await worker.emit(w.ws, "post.created", post());
  await worker.drain();
  return (await worker.deliveries()).map((row) => row.class);
}

describe("a delivery over TLS", () => {
  it("names the host to the server and signs exactly the bytes that arrive", async () => {
    const made = await endpointAt(`https://${HOST}:${receiver.port}/in`);
    expect(await sendOne()).toEqual(["delivered"]);
    const [got] = receiver.received;
    expect(got?.servername).toBe(HOST);
    const header = String(got?.headers["shoutory-signature"]);
    const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header) ?? [];
    const signed = Buffer.concat([Buffer.from(`${t}.`), got?.body ?? Buffer.alloc(0)]);
    expect(v1).toBe(createHmac("sha256", made.secret).update(signed).digest("hex"));
    expect(Object.keys(JSON.parse(String(got?.body))).sort()).toEqual(
      ["created_at", "data", "id", "sequence", "type", "version", "workspace_id"].sort(),
    );
  });

  it("ends as tls, with nothing received, when the certificate is for another name", async () => {
    await endpointAt(`https://${HOST}:${misnamed.port}/in`);
    expect(await sendOne()).toEqual(["tls", null]);
    expect(misnamed.received).toEqual([]);
  });

  it("does not follow a redirect", async () => {
    await endpointAt(`https://${HOST}:${receiver.port}/in`);
    receiver.answer = { status: 302, headers: { location: `https://${HOST}:${receiver.port}/elsewhere` } };
    expect(await sendOne()).toEqual(["redirect", null]);
    expect(receiver.received.map((got) => got.path)).toEqual(["/in"]);
  });
});

describe("what is stored of an answer", () => {
  // The slow receiver is given a shorter limit than the 10 s one asked for, so that the test does not wait it out.
  it.each([
    ["a receiver slower than the limit", { delayMs: 4000 }, 2000, "timeout", null, ""],
    ["an answer over 64 KiB", { body: "a".repeat(70_000) }, undefined, "delivered", 200, ""],
    [
      "a refusal with a text",
      { status: 400, body: "no such hook" },
      undefined,
      "client_error",
      400,
      "no such hook",
    ],
  ])("keeps %s as its class, code and excerpt", async (_name, answered, limit, cls, code, excerpt) => {
    const made = await endpointAt(`https://${HOST}:${receiver.port}/in`);
    receiver.answer = { status: 200, headers: {}, ...answered };
    const worker = realWorker(limit);
    await worker.emit(w.ws, "post.created", post());
    await worker.tick();
    await vi.waitFor(async () => expect((await worker.deliveries())[0]?.class).not.toBeNull(), {
      timeout: 4000,
      interval: 100,
    });
    expect(worker.limits).toEqual([10_000]);
    const [row] = await worker.deliveries();
    expect([row?.class, row?.response_code, row?.response_excerpt]).toEqual([cls, code, excerpt]);
    const log = await w.fx.request(`/api/v1/workspaces/${w.ws}/webhook-endpoints/${made.id}/deliveries`, {
      headers: { cookie: w.owner.cookie },
    });
    const { data } = (await log.json()) as { data: { attempt: number; excerpt: string }[] };
    expect(data.find((entry) => entry.attempt === 1)?.excerpt).toBe(excerpt);
  });
});

describe("an address that is not allowed when it is sent", () => {
  it.each([
    ["a name that now resolves to a private address", ["10.0.0.7"], `https://${HOST}/in`],
    ["a name that now resolves to the metadata address", ["169.254.169.254"], `https://${HOST}/in`],
    ["a name with one allowed and one private answer", ["127.0.0.1", "192.168.1.5"], "receiver"],
    ["a stored metadata address", ["127.0.0.1"], "https://169.254.169.254/latest"],
    ["a stored private address", ["127.0.0.1"], "https://10.0.0.5/in"],
  ])("ends the attempt as blocked: %s", async (_name, resolved, url) => {
    await endpointAt(url === "receiver" ? `https://${HOST}:${receiver.port}/in` : url);
    answers = resolved;
    expect(await sendOne()).toEqual(["blocked", null]);
    expect(receiver.received).toEqual([]);
  });
});
