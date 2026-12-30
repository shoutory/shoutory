import { randomUUID } from "node:crypto";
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
const PROMPT = "prompt-canary-0009";
const ANSWER = "answer-canary-0009";
const NOTES = "notes-canary-0009";

const completion = {
  id: "chatcmpl-1",
  object: "chat.completion",
  created: 1,
  model: "model-a",
  choices: [{ index: 0, message: { role: "assistant", content: ANSWER }, finish_reason: "stop" }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
};
let completionStatus = 200;
const asked: string[] = [];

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
      const body = Buffer.concat(chunks).toString("utf8");
      let [status, answer]: [number, unknown] = [200, { data: [{ id: "model-a" }] }];
      if (request.url === "/v1/traces") exported.push(body);
      else if (request.url?.endsWith("/chat/completions")) {
        asked.push(body);
        status = completionStatus;
        answer = status === 200 ? completion : { error: { message: `refused ${CANARY} ${body}` } };
      } else received.push(request.headers);
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(answer));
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
async function useAKey(): Promise<{ ws: string; server: string }> {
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
  return { ws, server: server as string };
}

/** The assistant answers one request, is refused a second by a provider that quotes it, and one is accepted. */
async function useTheAssistant({ ws, server }: { ws: string; server: string }): Promise<string> {
  await w.fx.admin((client) =>
    client.query(
      `INSERT INTO app.feature_flag_overrides (flag_key, scope, scope_id, "on")
       VALUES ('ai-writing', 'workspace', $1, true)`,
      [ws],
    ),
  );
  const chosen = { provider: "openai_compatible", server_id: server, model: "model-a" };
  await ask(w, w.owner, "PUT", `${workspaceAi(ws)}/provider`, chosen);
  const notes = await w.fx.request(`/api/v1/workspaces/${ws}/notes`, {
    method: "PUT",
    headers: { cookie: w.owner.cookie, "if-match": '"1"' },
    body: { text: NOTES },
  });
  expect(notes.status).toBe(200);
  const writing = `${workspaceAi(ws)}/writing`;
  const wanted = { channel_ids: [], text: PROMPT };
  const estimated = await ask(w, w.owner, "POST", `${writing}/estimate`, wanted);
  expect(estimated.status).toBe(200);
  const { each } = await dataOf(estimated);
  const asked = { ...wanted, action: "rewrite", max_cost: each };
  const run = () => ask(w, w.owner, "POST", `${writing}/run`, { ...asked, request_id: randomUUID() });
  const first = await run();
  expect(first.status).toBe(200);
  const answer = await dataOf(first);
  expect(answer.text).toBe(ANSWER);
  expect((await ask(w, w.owner, "POST", `${writing}/${answer.id}/accept`)).status).toBe(204);
  completionStatus = 400;
  const refused = await run();
  expect(refused.ok).toBe(false);
  return refused.text();
}

interface Export {
  resourceSpans?: { scopeSpans: { scope: { name: string }; spans: unknown[] }[] }[];
}
const scopesOf = (body: string) =>
  ((JSON.parse(body) as Export).resourceSpans ?? []).flatMap((resource) => resource.scopeSpans);

describe("an AI key and the product's traces", () => {
  it("a key, a prompt and an answer are in no span, log line or error of the server", async () => {
    const saved = await useAKey();
    expect(received.map((headers) => headers.authorization)).toEqual([
      `Bearer ${CANARY}`,
      `Bearer ${CANARY}`,
    ]);
    const error = await useTheAssistant(saved);
    // Both requests left with the text and the notes, so the search below looks for what really travelled.
    expect(asked.filter((body) => body.includes(PROMPT) && body.includes(NOTES))).toHaveLength(2);
    expect(leaks(`${error}\n${w.fx.logged.join("")}`, [CANARY, PROMPT, ANSWER, NOTES])).toEqual([]);
    await telemetry?.shutdown();
    // The outbound client's own spans are there, so the search below reads the call that held the key.
    const calls = exported.flatMap(scopesOf).filter((scope) => scope.scope.name.includes("undici"));
    expect(calls.flatMap((scope) => scope.spans).length).toBeGreaterThan(0);
    expect(leaks(exported.join("\n"), [CANARY, PROMPT, ANSWER, NOTES])).toEqual([]);
  });
});
