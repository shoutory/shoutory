import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { egressFetch } from "@shoutory/provider-sdk/egress";
import { createOperatorPolicy } from "@shoutory/provider-sdk/egress/policy";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTelemetry, type Telemetry } from "../../src/telemetry/telemetry.js";
import { ask, dataOf, freshTenant, orgAi, workspaceAi } from "../support/ai-world.js";
import { leaks } from "../support/canary.js";
import { type OAuthWorld, startOAuthWorld } from "../support/oauth-world.js";

// The product's own tracing, over a call that carries a key to a provider: what it exports is what a collector gets.
const CANARY = "ai-key-canary-0009";

let w: OAuthWorld;
let telemetry: Telemetry | undefined;
let loopback: Server;
let origin: string;
const exported: string[] = [];
const received: IncomingHttpHeaders[] = [];

beforeAll(async () => {
  loopback = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      if (request.url === "/v1/traces") exported.push(Buffer.concat(chunks).toString("utf8"));
      else received.push(request.headers);
      response.writeHead(200, { "content-type": "application/json" }).end('{"data":[{"id":"model-a"}]}');
    });
  });
  await new Promise<void>((resolve) => loopback.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(loopback.address() as AddressInfo).port}`;
  telemetry = await startTelemetry({ OTEL_EXPORTER_OTLP_ENDPOINT: origin });
  const operator = createOperatorPolicy({ allowCidrs: ["127.0.0.0/8"] });
  w = await startOAuthWorld(undefined, { ai: { egress: egressFetch, operator, localServers: [origin] } });
}, 60_000);
afterAll(async () => {
  loopback.closeAllConnections();
  loopback.close();
  await w.fx.close();
});

/** Saves a key on the loopback server, then tests it saved and typed. */
async function useAKey(): Promise<void> {
  const { org, ws } = await freshTenant(w);
  const added = await ask(w, w.owner, "POST", `${orgAi(org)}/servers`, { base_url: `${origin}/v1` });
  const server = (await dataOf(added)).id;
  const typed = { provider: "openai_compatible", server_id: server, key: CANARY };
  const saved = await ask(w, w.owner, "POST", `${workspaceAi(ws)}/keys`, { ...typed, label: "main" });
  const id = (await dataOf(saved)).id;
  for (const body of [{ key_id: id }, typed]) {
    const tested = await ask(w, w.owner, "POST", `${workspaceAi(ws)}/keys/test`, body);
    expect(await dataOf(tested)).toEqual({ verdict: "ok" });
  }
}

interface Export {
  resourceSpans?: { scopeSpans: { scope: { name: string }; spans: unknown[] }[] }[];
}
const scopesOf = (body: string) =>
  ((JSON.parse(body) as Export).resourceSpans ?? []).flatMap((resource) => resource.scopeSpans);

describe("an AI key and the product's traces", () => {
  it("a key that travels to a provider is in no span the server exports", async () => {
    await useAKey();
    expect(received.map((headers) => headers.authorization)).toEqual([
      `Bearer ${CANARY}`,
      `Bearer ${CANARY}`,
    ]);
    await telemetry?.shutdown();
    // The outbound client's own spans are there, so the search below reads the call that held the key.
    const calls = exported.flatMap(scopesOf).filter((scope) => scope.scope.name.includes("undici"));
    expect(calls.flatMap((scope) => scope.spans).length).toBeGreaterThan(0);
    expect(leaks(exported.join("\n"), [CANARY])).toEqual([]);
  });
});
