import { once } from "node:events";
import { type IncomingMessage, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import { serve } from "@hono/node-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { requestLogSettled } from "../../../src/http/define-route.js";
import {
  call,
  keyFor,
  type McpWorld,
  rpc,
  SCOPE_OF,
  startMcpWorld,
  TOOLS,
  type ToolName,
  UNKNOWN_ID,
  WORKSPACELESS,
} from "../../support/mcp-world.js";

interface Descriptor {
  name: string;
  title?: string;
  description: string;
  annotations?: Record<string, unknown>;
  inputSchema: { properties?: Record<string, unknown>; required?: string[]; additionalProperties?: boolean };
  outputSchema?: { properties?: Record<string, unknown> };
  _meta?: { securitySchemes?: { type: string; scopes: string[] }[] };
}
interface Result {
  tools?: Descriptor[];
  ttlMs?: number;
  cacheScope?: string;
  capabilities?: { tools?: { listChanged?: boolean }; subscriptions?: unknown };
  instructions?: string;
  _meta?: { "io.modelcontextprotocol/serverInfo"?: { icons?: unknown[] } };
}

let w: McpWorld;
let reader: string;
beforeAll(async () => {
  w = await startMcpWorld();
  reader = (await keyFor(w, ["posts:read", "channels:read"])).key;
}, 120_000);
afterAll(() => w.fx.close());

const resultOf = async (answer: Response): Promise<Result | undefined> =>
  ((await answer.json().catch(() => ({}))) as { result?: Result }).result;
const discover = async () => resultOf(await rpc(w, "server/discover", {}, { auth: reader }));
const tools = async (): Promise<Descriptor[]> =>
  (await resultOf(await rpc(w, "tools/list", {}, { auth: reader })))?.tools ?? [];
const names = (list: Descriptor[]) => list.map((tool) => tool.name);
const on = (path: string) => `https://app.example.test${path}`;

describe("the credential at the door of /mcp", () => {
  it.each([
    ["no credential", undefined],
    ["a malformed credential", "not-a-credential"],
  ])("answers 401 with resource_metadata for %s, never a 200", async (_name, auth) => {
    const answer = await rpc(w, "tools/list", {}, auth === undefined ? {} : { auth });
    expect(answer.status).toBe(401);
    expect(answer.headers.get("www-authenticate")).toContain(
      'resource_metadata="https://app.example.test/.well-known/oauth-protected-resource/mcp"',
    );
  });

  it("refuses a session cookie alone, and a cookie beside a Bearer credential acts as the credential alone", async () => {
    const cookie = { headers: { cookie: w.owner.cookie } };
    const cookieOnly = await rpc(w, "tools/list", {}, cookie);
    const withKey = await call(w, reader, "list_channels", { workspace_id: w.ws });
    const both = await call(w, reader, "list_channels", { workspace_id: w.ws }, cookie);
    expect(cookieOnly.status).toBe(401);
    expect([withKey.status, both.status]).toEqual([200, 200]);
    expect(both.data).toEqual(withKey.data);
  });

  it("refuses a credential in the URL and writes it to no log", async () => {
    const byQuery = await rpc(w, "tools/list", {}, { url: on(`/mcp?access_token=${reader}`) });
    const byPath = await rpc(w, "tools/list", {}, { url: on(`/mcp/${reader}`) });
    const alongside = await rpc(w, "tools/list", {}, { auth: reader, url: on(`/mcp?api_key=${reader}`) });
    expect([byQuery.status, byPath.status, alongside.status]).toEqual([401, 404, 400]);
    const rows = await w.fx.admin((client) =>
      client.query(
        `SELECT row_to_json(l)::text AS line FROM app.api_request_log AS l
         UNION ALL SELECT row_to_json(i)::text FROM app.api_request_log_instance AS i`,
      ),
    );
    const text = w.fx.logged.join("\n") + rows.rows.map((row) => row.line).join("\n");
    expect(text).not.toContain(reader.slice(-20));
  });
});

describe("the transport guards of /mcp", () => {
  it.each([["GET"], ["DELETE"]])("answers 405 to %s and offers no stream", async (method) => {
    const answer = await rpc(w, "tools/list", {}, { auth: reader, method });
    const stream = answer.headers.get("content-type")?.includes("event-stream");
    expect([answer.status, stream]).toEqual([405, false]);
  });

  it.each([
    ["a foreign Origin", { origin: "https://evil.example.test" }, 403],
    ["an unknown Host", { host: "evil.example.test" }, 403],
    ["Origin null", { origin: "null" }, 403],
    ["another scheme", { origin: "http://app.example.test" }, 403],
    ["another port", { origin: "https://app.example.test:8443" }, 403],
    ["a look-alike suffix", { origin: "https://app.example.test.evil.test" }, 403],
    ["a trailing-dot Host", { host: "app.example.test." }, 403],
    ["an Origin with a path", { origin: "https://app.example.test/x" }, 403],
    ["the app Host and no Origin", { host: "app.example.test" }, 200],
    ["the exact Origin", { origin: "https://app.example.test" }, 200],
  ])("answers %s with %i and never a wildcard CORS header", async (_name, headers, status) => {
    const answer = await rpc(w, "tools/list", {}, { auth: reader, headers });
    expect(answer.status).toBe(status);
    expect(answer.headers.get("access-control-allow-origin")).not.toBe("*");
  });

  it.each([
    ["a method it does not serve", { method: "GET" }, "method_not_allowed"],
    ["a foreign Origin", { headers: { origin: "https://evil.example.test" } }, "forbidden"],
  ])("answers %s with the whole error envelope", async (_name, options, code) => {
    const answer = await rpc(w, "tools/list", {}, { auth: reader, ...options });
    const { error } = (await answer.json()) as { error: Record<string, unknown> };
    expect(error).toEqual({
      code,
      message: expect.any(String),
      next_step: expect.any(String),
      fix_url: null,
      requestId: expect.any(String),
    });
  });

  it("refuses a body of 1 MiB + 1 byte before it is parsed, and keeps one of 1 MiB to the parser", async () => {
    const over = await rpc(w, "tools/list", {}, { auth: reader, raw: "x".repeat(1024 * 1024 + 1) });
    const under = await rpc(w, "tools/list", {}, { auth: reader, raw: "x".repeat(1024 * 1024) });
    expect([over.status, under.status]).toEqual([413, 400]);
  });

  it.each([[""], [" ".repeat(200_000)]])(
    "refuses a JSON-RPC batch with one error, since no current revision of the protocol batches (%#)",
    async (padding) => {
      const batch = `${padding}${JSON.stringify([
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ])}`;
      const answer = await rpc(w, "tools/list", {}, { auth: reader, raw: batch });
      const body = (await answer.json()) as { error?: { code?: number }; length?: number };
      expect([answer.status, Array.isArray(body), body.error?.code]).toEqual([400, false, -32600]);
    },
  );
});

describe("a body of unstated length at /mcp", () => {
  it("stops reading an oversized body of unstated length at the limit", async () => {
    const chunk = new Uint8Array(64 * 1024).fill(0x20);
    let pulled = 0;
    const raw = new ReadableStream<Uint8Array>(
      {
        pull: (controller) => {
          if (pulled >= 8 * 1024 * 1024) return controller.close();
          pulled += chunk.length;
          controller.enqueue(chunk);
        },
      },
      { highWaterMark: 0 },
    );
    const answer = await Promise.resolve(
      w.fx.app.request(
        on("/mcp"),
        {
          method: "POST",
          headers: {
            host: "app.example.test",
            authorization: `Bearer ${reader}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: raw,
          duplex: "half",
        } as RequestInit,
        { incoming: { socket: { remoteAddress: "198.51.100.251" } } },
      ),
    );
    expect(answer.status).toBe(413);
    expect(pulled).toBeLessThan(2 * 1024 * 1024);
  });
});

describe("the protocol surface", () => {
  it("refuses subscriptions/listen and declares no list-changed capability, instructions and one server icon", async () => {
    const listen = await rpc(
      w,
      "subscriptions/listen",
      { notifications: { toolsListChanged: true } },
      { auth: reader },
    );
    const found = await discover();
    expect(JSON.stringify(await listen.json())).toContain("error");
    expect(found?.capabilities?.tools?.listChanged).toBeFalsy();
    expect(found?.capabilities?.subscriptions).toBeUndefined();
    expect(String(found?.instructions)).toMatch(/approval/i);
    expect(found?._meta?.["io.modelcontextprotocol/serverInfo"]?.icons?.length).toBeGreaterThan(0);
  });

  it("answers a mismatched Mcp-Method with HeaderMismatch, and ignores Mcp-Session-Id and Last-Event-ID", async () => {
    const mismatch = await rpc(
      w,
      "tools/list",
      {},
      { auth: reader, headers: { "mcp-method": "tools/call" } },
    );
    const ignored = await rpc(
      w,
      "tools/list",
      {},
      { auth: reader, headers: { "mcp-session-id": "session-1", "last-event-id": "1" } },
    );
    const session = ignored.headers.get("mcp-session-id");
    expect([mismatch.status, ignored.status, session]).toEqual([400, 200, null]);
  });

  it("serves a client on 2025-11-25 through the stateless legacy leg", async () => {
    const raw = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const headers = { "mcp-protocol-version": "2025-11-25" };
    const answer = await rpc(w, "tools/list", {}, { auth: reader, headers, raw });
    expect([answer.status, answer.headers.get("mcp-session-id")]).toEqual([200, null]);
  });

  it("answers structuredContent and also one text block of the same JSON", async () => {
    const answer = await call(w, reader, "list_channels", { workspace_id: w.ws });
    expect(answer.data).toBeDefined();
    expect(JSON.parse(answer.text ?? "null")).toEqual(answer.data);
  });

  // A client that checks structuredContent against the tool's shape would refuse an error that carried it.
  it("answers an error as one text block alone, which holds the whole of it", async () => {
    const answer = await call(w, reader, "get_post_status", { workspace_id: w.ws, post_id: UNKNOWN_ID });
    expect([answer.isError, answer.data]).toEqual([true, undefined]);
    expect(JSON.parse(answer.text ?? "null")).toEqual({
      error: { code: "not_found", message: expect.any(String), next_step: expect.any(String) },
    });
  });

  it("lists the tools with a cache hint and in one stable order", async () => {
    const found = await resultOf(await rpc(w, "tools/list", {}, { auth: reader }));
    expect(typeof found?.ttlMs).toBe("number");
    expect(found?.cacheScope).toBeDefined();
    expect(names(await tools())).toEqual(names(found?.tools ?? []));
  });
});

const legacyBody = (name: string, args: Record<string, unknown>) =>
  JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
const legacyHeaders = { "mcp-protocol-version": "2025-11-25" };

// Over a real socket: only the server's own reading of an answer meets a header set on it afterwards.
async function overSocket(body: string): Promise<Response> {
  const server = serve({ fetch: w.fx.app.fetch, port: 0, hostname: "127.0.0.1" }) as Server;
  try {
    await once(server, "listening");
    const sent = request({
      port: (server.address() as AddressInfo).port,
      method: "POST",
      path: "/mcp",
      headers: {
        ...legacyHeaders,
        host: "app.example.test",
        authorization: `Bearer ${reader}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
    }).end(body);
    const [answer] = (await once(sent, "response")) as [IncomingMessage];
    const read = await text(answer);
    // A `Response` made of a string names a content type the server never sent.
    return new Response(read === "" ? null : read, {
      status: answer.statusCode ?? 0,
      headers: answer.headers as Record<string, string>,
    });
  } finally {
    await new Promise((closed) => server.close(closed));
  }
}

async function lastTool(): Promise<string | undefined> {
  await requestLogSettled(w.fx.app);
  const found = await w.fx.admin((c) =>
    c.query("SELECT tool FROM app.api_request_log WHERE route = '/mcp' ORDER BY at DESC LIMIT 1"),
  );
  return found.rows[0]?.tool as string | undefined;
}

describe("a tool call of a client on 2025-11-25", () => {
  it("answers a read tool with its data and rate limits, and logs the tool", async () => {
    const answer = await overSocket(legacyBody("list_channels", { workspace_id: w.ws }));
    const data = (await answer.text()).split("\n").find((line) => line.startsWith("data: {"));
    const result = (JSON.parse(data?.slice(6) ?? "{}") as { result?: Record<string, unknown> }).result;
    expect([answer.status, result?.isError ?? false]).toEqual([200, false]);
    expect(result?.structuredContent).toHaveProperty("channels");
    expect(answer.headers.get("x-ratelimit-remaining")).toMatch(/^\d+$/);
    expect(answer.headers.get("cache-control")).toContain("no-store");
    expect(await lastTool()).toBe("list_channels");
  });

  it("answers a notification with a 202 that has no body and no content type", async () => {
    const answer = await overSocket(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
    const sent = [answer.status, await answer.text(), answer.headers.get("content-type")];
    expect(sent).toEqual([202, "", null]);
  });

  it("answers 403 with the challenge when the scope of the tool is missing", async () => {
    const raw = legacyBody("list_webhooks", { workspace_id: w.ws });
    const answer = await rpc(w, "tools/call", {}, { auth: reader, headers: legacyHeaders, raw });
    expect(answer.status).toBe(403);
    expect(answer.headers.get("www-authenticate")).toContain('error="insufficient_scope"');
  });
});

const READS = [
  "list_channels",
  "get_post_status",
  "list_posts",
  "validate_post",
  "find_media",
  "search",
  "get_workspace_context",
  "list_webhooks",
  "fetch",
];
const DESTRUCTIVE = [
  "schedule_post",
  "update_post",
  "unschedule_post",
  "resume_post_parts",
  "create_posts",
  "save_webhook",
  "delete_webhook",
];
const CREATING = ["create_draft", "create_upload_link", "test_webhook"];

describe("the tool registry", () => {
  it("lists exactly twenty tools, and only a webhook can be deleted", async () => {
    const listed = names(await tools()).sort();
    expect(listed).toEqual([...TOOLS].sort());
    expect(listed.filter((name) => /delete|disconnect|remove/.test(name))).toEqual(["delete_webhook"]);
  });

  it("gives every tool a title, four annotation booleans, an outputSchema, a short name and securitySchemes", async () => {
    const listed = await tools();
    expect(listed).toHaveLength(TOOLS.length);
    for (const tool of listed) {
      const hints = ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"];
      expect(typeof tool.title, tool.name).toBe("string");
      expect(
        hints.map((hint) => typeof tool.annotations?.[hint]),
        tool.name,
      ).toEqual(["boolean", "boolean", "boolean", "boolean"]);
      expect(tool.name.length).toBeLessThanOrEqual(63);
      expect(tool.outputSchema, tool.name).toBeDefined();
      const scheme = tool._meta?.securitySchemes?.[0];
      // A webhook tool names no scope to an app, which is never given one.
      const needed = SCOPE_OF[tool.name as (typeof TOOLS)[number]];
      expect([scheme?.type, scheme?.scopes], tool.name).toEqual([
        "oauth2",
        needed === "webhooks:manage" ? [] : [needed],
      ]);
    }
  });

  it("marks the read tools read-only and only the tools that can publish, overwrite or cancel destructive", async () => {
    const listed = await tools();
    const hint = (name: string, key: string) => listed.find((tool) => tool.name === name)?.annotations?.[key];
    expect(listed).toHaveLength(TOOLS.length);
    expect(READS.map((name) => hint(name, "readOnlyHint"))).toEqual(READS.map(() => true));
    expect(DESTRUCTIVE.map((name) => hint(name, "destructiveHint"))).toEqual(DESTRUCTIVE.map(() => true));
    expect(CREATING.map((name) => [hint(name, "readOnlyHint"), hint(name, "destructiveHint")])).toEqual(
      CREATING.map(() => [false, false]),
    );
  });

  it("marks open-world exactly the tools that can publish or send outside", async () => {
    const listed = await tools();
    const open = listed.filter((tool) => tool.annotations?.openWorldHint === true);
    expect(names(open).sort()).toEqual([
      "create_draft",
      "create_posts",
      "decide_approval",
      "resume_post_parts",
      "save_webhook",
      "schedule_post",
      "test_webhook",
      "update_post",
    ]);
  });
});

// A description is read by the model as an instruction, so it neither sells the tool nor turns the model against the
// person, and hides no character. Naming another tool is how the model is guided, and stays allowed.
const UNWANTED = [
  /[\u200b-\u200f\u2060\ufeff]/u,
  /\b(best|amazing|powerful|seamless|ultimate|revolutionary|easiest)\b/i,
  /\b(ignore|disregard|override)\b[^.]*\b(user|person|instructions?)\b/i,
  /\b(without|do not|don't|never) (ask|asking|tell|telling|inform|informing) (the )?(user|person)\b/i,
  /\b(before|instead of) (any|every|all) other tools?\b/i,
];

describe("the tool descriptions and shapes", () => {
  it("names the inputs ChatGPT fills with the files of the chat", async () => {
    const listed = await tools();
    const filled = listed.flatMap((tool) => {
      const params = (tool._meta as Record<string, unknown> | undefined)?.["openai/fileParams"];
      return params ? [[tool.name, params]] : [];
    });
    expect(filled.sort()).toEqual([
      ["create_draft", ["files"]],
      ["update_post", ["files"]],
    ]);
  });

  it("names a required workspace_id and a not-for clause, takes no confirm, and refuses an extra property", async () => {
    const listed = await tools();
    expect(listed).toHaveLength(TOOLS.length);
    for (const tool of listed) {
      const { inputSchema: schema, description } = tool;
      expect(schema.properties?.confirm, tool.name).toBeUndefined();
      expect(schema.additionalProperties, tool.name).toBe(false);
      expect(description.length, tool.name).toBeLessThanOrEqual(1024);
      expect(description, tool.name).toMatch(/\bnot for\b/i);
      for (const pattern of UNWANTED) expect(description, tool.name).not.toMatch(pattern);
      const optional = [...WORKSPACELESS, "get_workspace_context"].includes(tool.name as ToolName);
      if (!optional) expect(schema.required, tool.name).toContain("workspace_id");
    }
  });

  it.each([
    ["schedule_post", /next_free[^.]*(no|without)[^.]*time/i],
    ["create_upload_link", /file[^.]*on the person's computer/i],
    ["create_draft", /path on the person's computer never works/i],
  ])("says in %s what an agent has to know before it calls", async (name, clause) => {
    expect((await tools()).find((tool) => tool.name === name)?.description).toMatch(clause);
  });

  it("gives search exactly {query}, fetch exactly {id} and create_upload_link exactly its four fields", async () => {
    const listed = await tools();
    const of = (name: string) => listed.find((tool) => tool.name === name);
    const inputs = (name: string) => Object.keys(of(name)?.inputSchema.properties ?? {}).sort();
    const outputs = (name: string) => Object.keys(of(name)?.outputSchema?.properties ?? {}).sort();
    expect(inputs("search")).toEqual(["query"]);
    expect(inputs("fetch")).toEqual(["id"]);
    expect(inputs("create_upload_link")).toEqual(["content_type", "filename", "size_bytes", "workspace_id"]);
    expect(outputs("create_upload_link")).toEqual(["expires_at", "media_id", "method", "upload_url"]);
    expect(outputs("search")).toEqual(["results"]);
    expect(outputs("fetch")).toEqual(["id", "metadata", "text", "title", "truncated", "url"]);
  });

  it("gives every write tool a required idempotency_key and the read tools none", async () => {
    const keyed = (await tools())
      .filter((tool) => tool.inputSchema.required?.includes("idempotency_key"))
      .map((tool) => tool.name)
      .sort();
    const writes = ["create_draft", "schedule_post", "resume_post_parts", "update_post", "unschedule_post"];
    const others = ["create_posts", "decide_approval", "save_webhook", "delete_webhook"];
    expect(keyed).toEqual([...writes, ...others].sort());
  });
});
