import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { cloneTemplate, readTestEnv, type TestDatabase } from "@shoutory/db/testing";
import { egressFetch } from "@shoutory/provider-sdk/egress";
import { createOperatorPolicy } from "@shoutory/provider-sdk/egress/policy";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { AI_CALL_LIMITS, type AiCallWanted, callModel } from "../../src/ai/call.js";
import { type AiCallLimits, aiFetchFor } from "../../src/ai/egress.js";
import { createLogger } from "../../src/logging/logger.js";
import { type CallWorld, callKeys, plantCallWorld, sqlOn } from "../support/ai-call-world.js";

const ANSWER = "مرحبا";
const completion = (more: Record<string, unknown> = {}) => ({
  id: "chatcmpl-1",
  object: "chat.completion",
  created: 1,
  model: "model-a",
  choices: [{ index: 0, message: { role: "assistant", content: ANSWER }, finish_reason: "stop" }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  ...more,
});

interface Reply {
  status?: number;
  body?: unknown;
  raw?: string;
  delayMs?: number;
  location?: string;
  limits?: AiCallLimits;
  before?: () => Promise<unknown>;
}

let db: TestDatabase;
const sql = sqlOn(() => db);
let server: HttpServer;
let port: number;
let reply: Reply = {};
const received: string[] = [];
const lines: string[] = [];

beforeAll(async () => {
  db = await cloneTemplate(readTestEnv(), inject("shoutoryTemplate"));
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", async () => {
      received.push(Buffer.concat(chunks).toString("utf8"));
      const now = reply;
      await now.before?.();
      await sleep(now.delayMs ?? 0);
      const location = now.location === undefined ? {} : { location: now.location };
      response.writeHead(now.status ?? 200, { "content-type": "application/json", ...location });
      response.end(now.raw ?? JSON.stringify(now.body ?? completion()));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
}, 60_000);
beforeEach(() => {
  reply = {};
});
afterAll(async () => {
  server?.closeAllConnections();
  server?.close();
  await db?.drop();
});

const world = () => plantCallWorld(sql, { scheme: "http", host: "127.0.0.1", port }, "ai-key-0010");

function call(w: CallWorld, more: Partial<AiCallWanted> = {}) {
  const ai = {
    egress: egressFetch,
    operator: createOperatorPolicy({ allowCidrs: ["127.0.0.0/8"] }),
    localServers: [`http://127.0.0.1:${port}`],
  };
  const logger = createLogger({ secrets: [], stream: { write: (line) => void lines.push(line) } });
  const fetchFor = aiFetchFor(ai, reply.limits ?? AI_CALL_LIMITS);
  return callModel(
    { pool: db.pool("app"), keys: callKeys, fetchFor, logger },
    {
      principal: { principalKind: "user", principalId: w.editor },
      workspaceId: w.ws,
      purpose: "rewrite",
      data: [{ source: "user", text: "a post" }],
      ...more,
    },
  );
}

const rowOf = async (w: CallWorld) =>
  (
    await sql(
      `SELECT state, reserved_credits::int AS reserved, booked_credits::int AS booked,
         overage_credits::int AS overage, input_tokens, output_tokens, provider_response_id, error_class,
         (SELECT sum(credits_used)::int FROM app.ai_workspace_counters WHERE workspace_id = $1) AS used
       FROM app.ai_calls WHERE workspace_id = $1`,
      [w.ws],
    )
  )[0] as Record<string, number | string | null>;

// The fallback profile of a customer's own server: 1,000 credits for 1,000 tokens in, 5,000 out.
const priced = (input: number, output: number) => input + output * 5;
const byteBound = (body: string) => {
  const sent = JSON.parse(body) as { messages: { content: string }[] };
  return sent.messages.reduce((sum, one) => sum + Buffer.byteLength(one.content, "utf8"), 256);
};
const ANSWER_BYTES = Buffer.byteLength(ANSWER, "utf8");

describe("an answered call", () => {
  it("books what was measured, keeps the response id and sends the purpose's output limit", async () => {
    const w = await world();
    await expect(call(w, { bannedWords: [ANSWER] })).resolves.toMatchObject({
      text: ANSWER,
      state: "complete",
      bannedWords: [ANSWER],
      moderation: "local",
      keySource: "workspace",
      providerResponseId: "chatcmpl-1",
    });
    expect(JSON.parse(received.at(-1) ?? "")).toMatchObject({ max_tokens: 4_000 });
    expect(await rowOf(w)).toMatchObject({
      state: "booked",
      booked: priced(10, 5),
      used: priced(10, 5),
      input_tokens: 10,
      output_tokens: 5,
      provider_response_id: "chatcmpl-1",
    });
  });

  it.each([
    ["missing", undefined],
    ["negative", -1],
    ["a fraction", 1.5],
    ["1e18", 1e18],
  ])("counts a count itself where the provider's is %s", async (_title, count) => {
    const usage = count === undefined ? undefined : { prompt_tokens: count, completion_tokens: count };
    reply = { body: completion({ usage }) };
    const w = await world();
    await call(w);
    const bound = byteBound(received.at(-1) ?? "");
    expect(await rowOf(w)).toMatchObject({
      booked: priced(bound, ANSWER_BYTES),
      input_tokens: null,
      output_tokens: null,
    });
  });

  it("books a measure over the reserve whole and records the overage", async () => {
    reply = { body: completion({ usage: { prompt_tokens: 100_000, completion_tokens: 4_000 } }) };
    const w = await world();
    await call(w);
    const row = await rowOf(w);
    expect(row.booked).toBe(priced(100_000, 4_000));
    expect(row.overage).toBe((row.booked as number) - (row.reserved as number));
    expect(row.used).toBe(row.booked);
  });
});

describe("an answer, whatever else it carries", () => {
  it.each([
    ["holds a NUL and runs long", `a\u0000${"b".repeat(300)}`, `a${"b".repeat(199)}`],
    ["is not a string", 7, null],
  ])("books an answer whose response id %s", async (_title, id, stored) => {
    reply = { body: completion({ id }) };
    const w = await world();
    await expect(call(w)).resolves.toMatchObject({ text: ANSWER, providerResponseId: stored });
    expect(await rowOf(w)).toMatchObject({ state: "booked", provider_response_id: stored });
  });

  it("is settled for a person removed in the middle of it", async () => {
    const w = await world();
    reply = { before: () => sql("DELETE FROM app.workspace_members WHERE user_id = $1", [w.editor]) };
    await expect(call(w)).resolves.toMatchObject({ text: ANSWER });
    expect(await rowOf(w)).toMatchObject({ state: "booked", booked: priced(10, 5) });
  });
});

const REFUSED: [number, string][] = [
  [400, "bad_answer"],
  [401, "rejected_key"],
  [429, "rate_limited"],
];
const UNKNOWN: [string, Reply][] = [
  ["a redirect", { status: 302, location: "/elsewhere", body: {} }],
  ["a 408", { status: 408, body: {} }],
  ["a 500", { status: 500, body: {} }],
  ["a broken answer", { raw: "{not json" }],
  ["an oversized answer", { raw: `"${"x".repeat(5_000)}"`, limits: { ...AI_CALL_LIMITS, maxBytes: 4_096 } }],
  ["a time-out", { delayMs: 2_000, limits: { ...AI_CALL_LIMITS, timeoutMs: 1_000 } }],
];

describe("a failed call", () => {
  it.each(REFUSED)("books nothing for a refusal answer: %i", async (status, errorClass) => {
    reply = { status, body: {} };
    const w = await world();
    const sent = received.length;
    await expect(call(w)).rejects.toMatchObject({ errorClass });
    expect(received).toHaveLength(sent + 1);
    expect(await rowOf(w)).toMatchObject({ state: "released", booked: 0, used: 0, error_class: errorClass });
  });

  it.each(UNKNOWN)("books the whole reserve for %s, and asks once", async (_title, answer) => {
    reply = answer;
    const w = await world();
    const sent = received.length;
    await expect(call(w)).rejects.toMatchObject({ name: "AiError" });
    expect(received).toHaveLength(sent + 1);
    const row = await rowOf(w);
    expect(row).toMatchObject({ state: "booked", booked: row.reserved, used: row.reserved });
  });

  it("books the whole reserve when its caller gives up", async () => {
    const stop = new AbortController();
    reply = { before: async () => stop.abort(), delayMs: 100 };
    const w = await world();
    await expect(call(w, { signal: stop.signal })).rejects.toMatchObject({ errorClass: "aborted" });
    const row = await rowOf(w);
    expect(row).toMatchObject({ state: "booked", booked: row.reserved });
  });
});

// A booking that fails the first `times` times: a sequence keeps its count through a rollback.
async function failBooking(w: CallWorld, times: number): Promise<void> {
  const name = `fail_${w.ws.replaceAll("-", "")}`;
  await sql(`CREATE SEQUENCE app.${name}`);
  await sql(`GRANT USAGE ON SEQUENCE app.${name} TO shoutory_definer`);
  await sql(
    `CREATE FUNCTION app.${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
       IF nextval('app.${name}') <= ${times} THEN RAISE EXCEPTION 'planted'; END IF; RETURN NEW; END $$`,
  );
  await sql(
    `CREATE TRIGGER ${name} BEFORE UPDATE ON app.ai_calls FOR EACH ROW
       WHEN (NEW.workspace_id = '${w.ws}') EXECUTE FUNCTION app.${name}()`,
  );
}

describe("a booking that fails", () => {
  it.each([
    ["is tried again until it holds", 2, "booked"],
    ["is left open for the sweeper, with the answer given and the call's id logged", 3, "open"],
  ])("%s", async (_title, times, state) => {
    const w = await world();
    await failBooking(w, times);
    lines.length = 0;
    const answer = await call(w);
    expect(answer.text).toBe(ANSWER);
    expect(await rowOf(w)).toMatchObject({ state });
    const logged = lines.filter((line) => line.includes("ai_call_not_settled"));
    expect(logged).toHaveLength(state === "open" ? 1 : 0);
    expect(logged.join("")).toContain(state === "open" ? answer.callId : "");
  });
});

describe("a request that cannot be sent", () => {
  it("with data too large for the prompt is refused before any call is counted or sent", async () => {
    const w = await world();
    const sent = received.length;
    const data = [{ source: "user", text: "x".repeat(20_000) }] as const;
    await expect(call(w, { data: [...data] })).rejects.toMatchObject({ errorClass: "refused_input" });
    expect(received).toHaveLength(sent);
    expect(await sql("SELECT 1 FROM app.ai_calls WHERE workspace_id = $1", [w.ws])).toEqual([]);
  });
});
