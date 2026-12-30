import { randomUUID } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import { cloneTemplate, readTestEnv, type TestDatabase } from "@shoutory/db/testing";
import { egressFetch } from "@shoutory/provider-sdk/egress";
import { createOperatorPolicy } from "@shoutory/provider-sdk/egress/policy";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { type AiCallWanted, callModel } from "../../src/ai/call.js";
import { aiFetchFor } from "../../src/ai/egress.js";
import { createLogger } from "../../src/logging/logger.js";
import { startTelemetry, type Telemetry } from "../../src/telemetry/telemetry.js";
import { type CallWorld, callKeys, plantCallWorld, type Server, sqlOn } from "../support/ai-call-world.js";
import { leaks } from "../support/canary.js";

const KEY = "ai-key-0008";
const PROMPT = "prompt-0008";
const ANSWER = "answer-0008";

let db: TestDatabase;
const sql = sqlOn(() => db);
let loopback: HttpServer;
let port: number;
let closedPort: number;
let telemetry: Telemetry | undefined;
let status = 200;
const received: string[] = [];
const exported: string[] = [];
const lines: string[] = [];

const answerOf = (asked: string) =>
  status === 200
    ? {
        id: "chatcmpl-1",
        object: "chat.completion",
        created: 1,
        model: "model-a",
        choices: [{ index: 0, message: { role: "assistant", content: ANSWER }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }
    : { error: { message: `refused ${KEY} ${asked}` } };

function serve(): HttpServer {
  return createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const traces = request.url === "/v1/traces";
      (traces ? exported : received).push(body);
      response.writeHead(traces ? 200 : status, { "content-type": "application/json" });
      response.end(JSON.stringify(traces ? {} : answerOf(body)));
    });
  });
}

const listening = (server: HttpServer): Promise<number> =>
  new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });

beforeAll(async () => {
  db = await cloneTemplate(readTestEnv(), inject("shoutoryTemplate"));
  loopback = serve();
  port = await listening(loopback);
  const gone = createServer();
  closedPort = await listening(gone);
  await new Promise((resolve) => gone.close(resolve));
  telemetry = await startTelemetry({ OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}` });
}, 60_000);
afterAll(async () => {
  loopback?.closeAllConnections();
  loopback?.close();
  await db?.drop();
});

const local = (at: number): Server => ({ scheme: "http", host: "127.0.0.1", port: at });

function call(w: CallWorld, server: Server, more: Partial<AiCallWanted> = {}, pool = db.pool("app")) {
  const ai = {
    egress: egressFetch,
    operator: createOperatorPolicy({ allowCidrs: ["127.0.0.0/8"] }),
    localServers: [port, closedPort].map((at) => `http://127.0.0.1:${at}`),
  };
  const logger = createLogger({ secrets: [], stream: { write: (line) => void lines.push(line) } });
  const fetchFor = aiFetchFor(ai, { timeoutMs: 5_000, maxBytes: 1_048_576 });
  return callModel(
    { pool, keys: callKeys, fetchFor, logger },
    {
      principal: { principalKind: "user", principalId: w.editor },
      workspaceId: w.ws,
      purpose: "rewrite",
      data: [{ source: "user", text: `${PROMPT} at ${server.host}` }],
      ...more,
    },
  );
}

const callsOf = (w: CallWorld) => sql("SELECT state FROM app.ai_calls WHERE workspace_id = $1", [w.ws]);
const creditsOf = async (w: CallWorld) =>
  (
    await sql(
      "SELECT coalesce(sum(credits_used), 0)::int AS n FROM app.ai_workspace_counters WHERE workspace_id = $1",
      [w.ws],
    )
  )[0]?.n as number;

// The day before and after as well, so the date may turn between the plant and the call.
const fillCap = (w: CallWorld) =>
  sql(
    `INSERT INTO app.ai_workspace_counters (workspace_id, day, credits_used)
     SELECT $1, (now() AT TIME ZONE 'UTC')::date + d, 1000000 FROM generate_series(-1, 1) AS d`,
    [w.ws],
  );

const twoOpenCalls = (w: CallWorld) =>
  sql(
    `INSERT INTO app.ai_calls (id, organization_id, workspace_id, principal_id, credential_id, provider_kind, model,
       purpose, profile_id, day, reserved_credits, key_source, lease_until)
     SELECT gen_random_uuid(), $1, $2, $3, $4, 'openai_compatible', 'model-a', 'rewrite', p.id, current_date, 1,
       'workspace', now() + interval '15 minutes'
     FROM app.ai_model_profiles AS p, generate_series(1, 2)
     WHERE p.provider_kind = 'openai_compatible' AND p.model IS NULL`,
    [w.org, w.ws, w.editor, w.key],
  );

const breakKey = (w: CallWorld) =>
  sql("UPDATE app.ai_credentials SET key_ciphertext = decode(repeat('5a', 24), 'hex') WHERE id = $1", [
    w.key,
  ]);

interface Unsent {
  title: string;
  server?: () => Server;
  arrange?: (w: CallWorld) => Promise<unknown>;
  wanted?: Partial<AiCallWanted>;
  code?: string;
  states: string[];
}

const UNSENT: Unsent[] = [
  { title: "the daily cap", arrange: fillCap, code: "ai_credit_cap_reached", states: [] },
  {
    title: "AI off",
    arrange: (w) =>
      sql("UPDATE app.workspace_ai_settings SET ai_enabled = false WHERE workspace_id = $1", [w.ws]),
    code: "ai_off",
    states: [],
  },
  {
    title: "no key",
    arrange: (w) => sql("DELETE FROM app.ai_credentials WHERE id = $1", [w.key]),
    code: "ai_no_key",
    states: [],
  },
  {
    title: "no model",
    arrange: (w) => sql("UPDATE app.workspace_ai_settings SET model = NULL WHERE workspace_id = $1", [w.ws]),
    code: "ai_not_chosen",
    states: [],
  },
  { title: "two calls still open", arrange: twoOpenCalls, code: "ai_busy", states: ["open", "open"] },
  {
    title: "an archived workspace",
    arrange: (w) => sql("UPDATE app.workspaces SET archived_at = now() WHERE id = $1", [w.ws]),
    code: "workspace_archived",
    states: [],
  },
  { title: "a stored key that will not open", arrange: breakKey, states: [] },
  { title: "a translation with no language", wanted: { purpose: "translate" }, states: [] },
  { title: "a rewrite with a language", wanted: { target: "ar" }, states: [] },
  {
    title: "a blocked address",
    server: () => ({ scheme: "https", host: "10.0.0.1", port: 443 }),
    states: ["released"],
  },
  { title: "a refused connection", server: () => local(closedPort), states: ["released"] },
];

// The app's pool, with a connection that fails around the start of a call. `sent` is every statement it was given.
function startingPool(fault?: "the answer is lost" | "the start never arrives") {
  const sent: string[] = [];
  const lost = new Error("connection lost");
  const connect = async () => {
    const client = await db.pool("app").connect();
    let starting = false;
    const query = async (text: string, values?: unknown[]) => {
      sent.push(text);
      starting ||= text.includes("app.ai_call_start(");
      if (starting && fault === "the start never arrives" && text.includes("app.ai_call_start(")) throw lost;
      const answer = await client.query(text, values);
      if (starting && fault === "the answer is lost" && text === "COMMIT") throw lost;
      return answer;
    };
    return {
      query,
      on: client.on.bind(client),
      off: client.off.bind(client),
      release: client.release.bind(client),
    };
  };
  return { pool: { connect } as unknown as ReturnType<TestDatabase["pool"]>, sent, lost };
}

const failureOf = (made: Promise<unknown>) =>
  made.then(
    () => expect.unreachable(),
    (thrown: unknown) => thrown,
  );

describe("a start whose outcome is not known", () => {
  it("is released where it was committed and the answer lost", async () => {
    const w = await plantCallWorld(sql, local(port), KEY);
    const { pool, lost } = startingPool("the answer is lost");
    const sent = received.length;
    expect(await failureOf(call(w, local(port), {}, pool))).toBe(lost);
    expect((await callsOf(w)).map((found) => found.state)).toEqual(["released"]);
    expect(await creditsOf(w)).toBe(0);
    expect(received).toHaveLength(sent);
  });

  it("throws the same error and leaves no row where it never reached the database", async () => {
    const w = await plantCallWorld(sql, local(port), KEY);
    const { pool, lost } = startingPool("the start never arrives");
    expect(await failureOf(call(w, local(port), {}, pool))).toBe(lost);
    expect(await callsOf(w)).toEqual([]);
    expect(await creditsOf(w)).toBe(0);
  });

  it("is not one the database refused, which nothing settles", async () => {
    const w = await plantCallWorld(sql, local(port), KEY);
    await fillCap(w);
    const { pool, sent } = startingPool();
    lines.length = 0;
    expect(await failureOf(call(w, local(port), {}, pool))).toMatchObject({ code: "ai_credit_cap_reached" });
    expect(sent.filter((text) => text.includes("app.ai_call_release("))).toEqual([]);
    expect(lines.join("")).not.toContain("ai_call_not_settled");
  });
});

describe("the price of a call", () => {
  it("is the model's own where it has one, else the fallback of its provider", async () => {
    status = 200;
    const [priced] = await sql(
      `INSERT INTO app.ai_model_profiles (provider_kind, model, input_weight, output_weight, max_output_tokens,
         price_source, as_of)
       VALUES ('openai_compatible', 'model-priced', 100000, 200000, 128000, 'planted', current_date) RETURNING id`,
    );
    const [fallback] = await sql(
      "SELECT id FROM app.ai_model_profiles WHERE provider_kind = 'openai_compatible' AND model IS NULL",
    );
    const w = await plantCallWorld(sql, local(port), KEY);
    const bookedFor = async (model: string) => {
      await sql("UPDATE app.workspace_ai_settings SET model = $2 WHERE workspace_id = $1", [w.ws, model]);
      // A text of its own: the canary test below counts the requests that hold the shared prompt.
      const { callId } = await call(w, local(port), { data: [{ source: "user", text: "a priced call" }] });
      const [row] = await sql(
        "SELECT profile_id, booked_credits::int AS booked FROM app.ai_calls WHERE id = $1",
        [callId],
      );
      return row;
    };
    // The server reports 10 tokens read and 5 written; a weight is the credits of 1,000 tokens.
    expect(await bookedFor("model-priced")).toEqual({ profile_id: priced?.id, booked: 2_000 });
    expect(await bookedFor("model-unlisted")).toEqual({ profile_id: fallback?.id, booked: 35 });
  });
});

describe("a call that fails before it leaves", () => {
  it.each(UNSENT)("$title: sends nothing and keeps no credits", async (row) => {
    const server = row.server?.() ?? local(port);
    const w = await plantCallWorld(sql, server, KEY);
    await row.arrange?.(w);
    const [before, sent] = [await creditsOf(w), received.length];
    const stored = await sql("SELECT key_ciphertext FROM app.ai_credentials WHERE id = $1", [w.key]);
    lines.length = 0;
    const error = await call(w, server, row.wanted).then(
      () => expect.unreachable(),
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(Error);
    if (row.code) expect(error).toMatchObject({ code: row.code });
    const secrets = [KEY, PROMPT, ...stored.map((one) => (one.key_ciphertext as Buffer).toString("hex"))];
    expect(leaks(`${printed(error)}\n${lines.join("")}`, secrets)).toEqual([]);
    expect(received).toHaveLength(sent);
    expect(await creditsOf(w)).toBe(before);
    expect((await callsOf(w)).map((found) => found.state)).toEqual(row.states);
  });
});

const printed = (error: unknown) =>
  `${String(error)}\n${JSON.stringify(error)}\n${inspect(error, { depth: 8 })}`;

describe("a call with an id its caller chose", () => {
  it.each([
    { purpose: "shorten", limit: 100 },
    { purpose: "adapt", limit: 100 },
    { purpose: "formal" },
    { purpose: "casual" },
  ] as const)("is counted under that id as a $purpose", async ({ purpose, ...bounded }) => {
    status = 200;
    const w = await plantCallWorld(sql, local(port), KEY);
    const callId = randomUUID();
    const data = [{ source: "user" as const, text: "a text to fit" }];
    const made = call(w, local(port), { purpose, ...bounded, callId, data });
    await expect(made).resolves.toMatchObject({ callId });
    const counted = await sql("SELECT id, purpose, state FROM app.ai_calls WHERE workspace_id = $1", [w.ws]);
    expect(counted).toEqual([{ id: callId, purpose, state: "booked" }]);
  });
});

describe("the prompt, the answer and the key of a call", () => {
  it("are in no log line, error, span or ai_calls row", async () => {
    const server = local(port);
    const w = await plantCallWorld(sql, server, KEY);
    await expect(call(w, server)).resolves.toMatchObject({ text: ANSWER });
    status = 400;
    const error = await call(w, server).then(
      () => expect.unreachable(),
      (thrown: unknown) => thrown,
    );
    expect(received.filter((body) => body.includes(PROMPT))).toHaveLength(2);
    await telemetry?.shutdown();
    const rows = await sql(
      "SELECT row_to_json(c)::text AS row FROM app.ai_calls AS c WHERE workspace_id = $1",
      [w.ws],
    );
    expect(rows).toHaveLength(2);
    expect(lines.join("")).toContain("model-a");
    expect(exported.join("")).toContain("undici");
    const seen = [lines.join(""), printed(error), exported.join(""), rows.map((r) => r.row).join("")];
    expect(leaks(seen.join("\n"), [KEY, PROMPT, ANSWER])).toEqual([]);
  });
});
