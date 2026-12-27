import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  call,
  clientFor,
  type Failure,
  failureOf,
  type Recorder,
  type Reply,
  recorder,
  refusal,
} from "../test/support/client.js";

const KEY = "sk-canary1";
const open: Recorder[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((server) => server.close()));
});

async function serve(...replies: Reply[]): Promise<Recorder> {
  const server = await recorder(...replies);
  open.push(server);
  return server;
}

const everyText = (value: unknown): string =>
  [
    String(value),
    inspect(value, { depth: Number.POSITIVE_INFINITY, showHidden: true, getters: true }),
    JSON.stringify(value) ?? "",
    (value as Error).stack ?? "",
  ].join("\n");

const ids = { workspace_id: "w1", post_id: "p1" };
const create = { workspace_id: "w1", body: { variants: [] } };
const ok: Reply = { status: 200, body: { data: { id: "p1" } } };

describe("the client never shows its key", () => {
  it.each<[string, Reply]>([
    ["a 401", refusal(401)],
    ["a 500", refusal(500)],
    ["a redirect", { status: 302, headers: { location: "/elsewhere" } }],
    ["a dropped answer", "drop"],
    ["a timeout", "hang"],
    ["an answer that is not JSON", { status: 201, text: "<html>" }],
  ])("not in the error, the log text or the JSON of the client after %s", async (_name, reply) => {
    const server = await serve(reply);
    const client = await clientFor(server.url, KEY, 200);
    const error = await failureOf(call(client, "createPost", create));
    expect(server.seen.length).toBeGreaterThan(0);
    expect(everyText(error)).not.toContain("canary");
    expect(everyText(client)).not.toContain("canary");
  });

  it.each([
    ["an inner newline", "sk-canary\n1"],
    ["a trailing newline", "sk-canary1\n"],
    ["a character outside ASCII", "sk-canaryé"],
  ])("refuses a key with %s without repeating it", async (_name, key) => {
    const good = await clientFor("http://127.0.0.1:9", KEY);
    expect(good).toBeDefined();
    const error = await failureOf(clientFor("http://127.0.0.1:9", key));
    expect(everyText(error)).not.toContain("canary");
  });

  it("refuses an idempotency key with a newline before anything is sent", async () => {
    const server = await serve(ok);
    const client = await clientFor(server.url);
    await failureOf(call(client, "createPost", create, { idempotencyKey: "a\nb" }));
    expect(server.seen).toHaveLength(0);
  });
});

describe("where the key may go", () => {
  it("does not follow a redirect to another host", async () => {
    const other = await serve(ok);
    const server = await serve({ status: 302, headers: { location: `${other.url}/api/v1/me` } });
    const error = await failureOf(call(await clientFor(server.url), "getMe"));
    expect(error.status).toBe(302);
    expect(server.seen).toHaveLength(1);
    expect(other.seen).toHaveLength(0);
  });

  it("refuses plain http to a host that is not this machine", async () => {
    await clientFor("http://localhost:9");
    await clientFor("http://127.0.0.1:9");
    await expect(clientFor("http://shoutory.example.test")).rejects.toThrow(/https/);
  });

  it("uploads to another host with the listed headers and never the key", async () => {
    const storage = await serve({ status: 200 });
    const client = await clientFor((await serve(ok)).url);
    const target = { url: `${storage.url}/bucket/a?sig=1`, headers: { "x-listed": "yes" } };
    await call(client, "upload", target, new Uint8Array([1, 2, 3]));
    expect(storage.seen).toHaveLength(1);
    expect(storage.seen[0]?.headers["x-listed"]).toBe("yes");
    expect(storage.seen[0]?.headers.authorization).toBeUndefined();
    expect([...(storage.seen[0]?.body ?? [])]).toEqual([1, 2, 3]);
  });

  it("uploads to its own server with the key", async () => {
    const server = await serve({ status: 200 });
    const client = await clientFor(server.url);
    await call(client, "upload", { url: "/api/v1/upload", headers: {} }, new Uint8Array([1]));
    expect(server.seen[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
  });

  it("refuses to upload over plain http when the server is https", async () => {
    const storage = await serve({ status: 200 });
    const client = await clientFor("https://shoutory.example.test");
    const target = { url: `${storage.url}/a`, headers: {} };
    await failureOf(call(client, "upload", target, new Uint8Array([1])));
    expect(storage.seen).toHaveLength(0);
  });
});

describe("what the server and a path value may be", () => {
  it.each(["", ".", ".."])('refuses the path value "%s" before sending', async (value) => {
    const server = await serve(ok);
    const client = await clientFor(server.url);
    await failureOf(call(client, "getPost", { workspace_id: "w1", post_id: value }));
    expect(server.seen).toHaveLength(0);
  });

  it.each(["a/b", "a?b", "a#b", "%2e%2e", "%2E%2E"])(
    'keeps the path value "%s" in one segment',
    async (value) => {
      const server = await serve(ok);
      await call(await clientFor(server.url), "getPost", { workspace_id: "w1", post_id: value });
      expect(server.seen[0]?.url).toBe(`/api/v1/workspaces/w1/posts/${encodeURIComponent(value)}`);
    },
  );

  it.each([
    "http://127.0.0.1:9/api",
    "http://127.0.0.1:9?a=1",
    "http://user:hunter22@127.0.0.1:9",
    "http://localhost.example.test",
    "http://127.0.0.1.example.test",
  ])('refuses the server "%s" without repeating a password', async (server) => {
    await clientFor("http://127.0.0.1:9");
    const error = await failureOf(clientFor(server));
    expect(everyText(error)).not.toContain("hunter22");
  });
});

describe("what an upload error says was done", () => {
  const failed = async (url: string, headers: Record<string, string> = {}) => {
    const server = await serve(ok);
    return failureOf(upload(await clientFor(server.url), url, headers));
  };

  it.each<[string, Reply, "none" | "unknown"]>([
    ["refused with a 403", { status: 403 }, "none"],
    ["answered with a redirect", { status: 307, headers: { location: "/elsewhere" } }, "unknown"],
    ["answered with a 500", { status: 500 }, "unknown"],
    ["lost", "drop", "unknown"],
  ])("when it was %s", async (_name, reply, outcome) => {
    const storage = await serve(reply);
    const error = await failed(`${storage.url}/a`);
    expect([error.name, error.outcome]).toEqual(["ShoutoryError", outcome]);
  });

  it("when the connection was refused", async () => {
    const closed = await recorder();
    await closed.close();
    expect((await failed(`${closed.url}/a`)).outcome).toBe("none");
  });

  it.each<[string, string, Record<string, string>]>([
    ["an address it may not send to", "ftp://store.example.test/a", {}],
    ["a header that cannot be sent", "/api/v1/upload", { "x-listed": "a\nb" }],
  ])("when it was never sent for %s", async (_name, url, headers) => {
    expect((await failed(url, headers)).outcome).toBe("none");
  });
});

describe("what the client refuses to take", () => {
  it.each<[string, unknown]>([
    ["none", undefined],
    ["null", null],
    ["a number", 12345],
  ])("refuses a key that is %s", async (_name, key) => {
    const made = clientFor("http://127.0.0.1:9", key === undefined ? "" : (key as string));
    expect((await failureOf(made)).message).toBe("the API key must be visible ASCII with no space");
  });

  it("refuses options with no key at all", async () => {
    const { Shoutory } = await import("./index.js");
    const made = () => new Shoutory({ server: "http://127.0.0.1:9" } as never);
    expect(made).toThrow("the API key must be visible ASCII with no space");
  });

  it("refuses an idempotency key that is not one, as a write not done", async () => {
    const server = await serve(ok);
    const made = call(await clientFor(server.url), "createPost", create, { idempotencyKey: "a b" });
    expect((await failureOf(made)).outcome).toBe("none");
  });

  it.each(["updatePost", "getMe"])("refuses an idempotency key on %s, which takes none", async (method) => {
    const server = await serve(ok);
    const client = await clientFor(server.url);
    const given = method === "getMe" ? undefined : { ...ids, if_match: "1", body: {} };
    const error = await failureOf(call(client, method, given, { idempotencyKey: "mine-1" }));
    expect([error.name, error.outcome]).toEqual(["ShoutoryError", "none"]);
    expect(server.seen).toHaveLength(0);
  });

  const limits: [string, unknown][] = [
    ["zero", 0],
    ["below zero", -5],
    ["not a number", Number.NaN],
    ["without end", Number.POSITIVE_INFINITY],
    ["above the largest a timer holds", 2_147_483_648],
    ["a text", "5000"],
  ];

  it.each(limits)("refuses a time limit that is %s for the client", async (_name, limit) => {
    const error = await failureOf(clientFor("http://127.0.0.1:9", KEY, limit as number));
    expect([error.name, error.message]).toEqual(["ShoutoryError", expect.stringContaining("timeoutMs")]);
  });

  it.each(limits)("refuses a time limit that is %s for one call", async (_name, limit) => {
    const server = await serve(ok);
    const made = call(await clientFor(server.url), "createPost", create, { timeoutMs: limit });
    const error = await failureOf(made);
    expect([error.name, error.outcome]).toEqual(["ShoutoryError", "none"]);
    expect(server.seen).toHaveLength(0);
  });

  it("takes a time limit with a fraction", async () => {
    const server = await serve(ok);
    const client = await clientFor(server.url, KEY, 5000.5);
    await expect(call(client, "getMe", undefined, { timeoutMs: 4000.5 })).resolves.toBeDefined();
  });
});

describe("the limit of one call", () => {
  it("ends that call instead of the client's own", { timeout: 20_000 }, async () => {
    const server = await serve("hang");
    const client = await clientFor(server.url);
    const post = { ...ids, if_match: "1", body: {} };
    const started = performance.now();
    const error = await failureOf(call(client, "updatePost", post, { timeoutMs: 300 }));
    expect(performance.now() - started).toBeLessThan(5000);
    expect(error.outcome).toBe("unknown");
  });

  it("an import waits past the client's own limit", { timeout: 20_000 }, async () => {
    const server = await serve("hang");
    const client = await clientFor(server.url, KEY, 200);
    const given = { workspace_id: "w1", body: { url: "https://example.test/a.png" } };
    const started = performance.now();
    await failureOf(call(client, "importMedia", given, { signal: AbortSignal.timeout(1000) }));
    expect(performance.now() - started).toBeGreaterThanOrEqual(900);
    expect(server.seen).toHaveLength(1);
  });

  it("a limit given on an import replaces the import's own", { timeout: 20_000 }, async () => {
    const server = await serve("hang");
    const client = await clientFor(server.url);
    const given = { workspace_id: "w1", body: { url: "https://example.test/a.png" } };
    const started = performance.now();
    await failureOf(call(client, "importMedia", given, { timeoutMs: 300 }));
    // Three attempts and the two waits between them; on the import's own limit each would last until the hang ends.
    expect(performance.now() - started).toBeLessThan(6000);
  });
});

describe("a version the call may leave out", () => {
  it.each([
    ["given", { if_match: "7" }, '"7"'],
    ["left out", {}, undefined],
  ])("is sent only when %s", async (_name, version, header) => {
    const server = await serve(ok);
    await call(await clientFor(server.url), "publishPost", { ...ids, ...version, body: {} });
    expect(server.seen[0]?.headers["if-match"]).toBe(header);
  });
});

describe("what a method takes", () => {
  const post = { workspace_id: "w1", post_id: "p1", if_match: "1" };

  it.each<[string, string, object, string]>([
    ["a name it does not have", "deletePost", { ...post, variant_ids: ["only-hush1"] }, "variant_ids"],
    ["a name of another method", "getPost", { ...ids, body: { draft: "only-hush1" } }, "body"],
    ["a version where it takes none", "getPost", { ...ids, if_match: "only-hush1" }, "if_match"],
    ["no body where it has one", "deletePost", post, "body"],
  ])("sends nothing for %s", async (_name, method, input, named) => {
    const server = await serve(ok);
    const error = await failureOf(call(await clientFor(server.url), method, input));
    expect(error.name).toBe("ShoutoryError");
    expect(error.message).toContain(named);
    expect(everyText(error)).not.toContain("hush1");
    expect(error.outcome).toBe("none");
    expect(server.seen).toHaveLength(0);
  });
});

describe("the version a write expects", () => {
  const post = { workspace_id: "w1", post_id: "p1", body: { variants: [] } };

  it.each<[unknown, string]>([
    [0, '"0"'],
    [12, '"12"'],
    ["0198-ab", '"0198-ab"'],
  ])("sends %s as %s", async (version, header) => {
    const server = await serve(ok);
    await call(await clientFor(server.url), "updatePost", { ...post, if_match: version });
    expect(server.seen[0]?.headers["if-match"]).toBe(header);
  });

  it.each<[string, unknown]>([
    ["below zero", -1],
    ["with a fraction", 1.5],
    ["past what a number holds exactly", 2 ** 53],
    ["not a number", Number.NaN],
    ["text with a newline", "7\n"],
    ["empty", ""],
    ["neither text nor a number", null],
  ])("is refused before sending when it is %s", async (_name, version) => {
    const server = await serve(ok);
    const made = call(await clientFor(server.url), "updatePost", { ...post, if_match: version });
    const error = await failureOf(made);
    expect([error.name, error.outcome]).toEqual(["ShoutoryError", "none"]);
    expect(error.message).toContain("if_match");
    expect(server.seen).toHaveLength(0);
  });
});

const upload = (client: Parameters<typeof call>[0], url: string, headers: Record<string, string> = {}) =>
  call(client, "upload", { url, headers }, new Uint8Array([1]));

describe("uploads", () => {
  it.each(["its own server", "another host"])("follows no redirect from %s", async (from) => {
    const other = await serve({ status: 200 });
    const redirect: Reply = { status: 307, headers: { location: `${other.url}/b` } };
    const first = await serve(redirect);
    const own = from === "its own server" ? first : await serve(ok);
    await failureOf(upload(await clientFor(own.url), `${first.url}/a`));
    expect(first.seen).toHaveLength(1);
    expect(other.seen).toHaveLength(0);
  });

  it("is not repeated when the answer is lost", async () => {
    const storage = await serve("drop");
    const client = await clientFor((await serve(ok)).url);
    await failureOf(upload(client, `${storage.url}/a`));
    expect(storage.seen).toHaveLength(1);
  });

  it.each<[string, Reply]>([
    ["a 403", { status: 403, text: "denied" }],
    ["a redirect", { status: 302, headers: { location: "/elsewhere" } }],
    ["a lost answer", "drop"],
  ])("keeps the signature and the listed headers out of the error after %s", async (_name, reply) => {
    const storage = await serve(reply);
    const client = await clientFor((await serve(ok)).url);
    const made = upload(client, `${storage.url}/a?sig=s3cr3t1`, { "x-listed": "v-hush1" });
    const text = everyText(await failureOf(made));
    expect(storage.seen).toHaveLength(1);
    expect(text).not.toContain("s3cr3t1");
    expect(text).not.toContain("v-hush1");
  });

  it("sends no key to a target that names another host without a scheme", async () => {
    const storage = await serve({ status: 200 });
    const client = await clientFor((await serve(ok)).url);
    await upload(client, `${storage.url.replace("http:", "")}/a`);
    expect(storage.seen).toHaveLength(1);
    expect(storage.seen[0]?.headers.authorization).toBeUndefined();
  });
});

interface Row {
  name: string;
  run?: "createPost" | "getPost" | "updatePost";
  replies: Reply[];
  calls: number;
  outcome?: "none" | "unknown";
  /** The client's limit, 500 ms unless given. */
  limit?: number;
}

const after0 = { "retry-after": "0" };
const inFlight = refusal(409, "idempotency_key_in_flight", after0);
const consumed = refusal(409, "idempotency_key_consumed");
const huge: Reply = { status: 200, text: `"${"a".repeat(8 * 1024 * 1024)}"` };

const rows: Row[] = [
  {
    name: "429 twice, then an answer",
    replies: [refusal(429, undefined, after0), refusal(429, undefined, after0), ok],
    calls: 3,
  },
  {
    name: "429 on an unkeyed write",
    run: "updatePost",
    replies: [refusal(429, undefined, after0), ok],
    calls: 2,
  },
  { name: "429 three times", replies: [refusal(429, undefined, after0)], calls: 3, outcome: "none" },
  { name: "429 without Retry-After", replies: [refusal(429)], calls: 1, outcome: "none" },
  {
    name: "429 with a fraction",
    replies: [refusal(429, undefined, { "retry-after": "1.5" })],
    calls: 1,
    outcome: "none",
  },
  {
    name: "429 above the cap",
    replies: [refusal(429, undefined, { "retry-after": "61" })],
    calls: 1,
    outcome: "none",
  },
  { name: "409 with Retry-After", replies: [inFlight, ok], calls: 2 },
  { name: "409 without Retry-After", replies: [refusal(409, "version_conflict")], calls: 1, outcome: "none" },
  { name: "400", replies: [refusal(400)], calls: 1, outcome: "none" },
  { name: "a redirect", replies: [{ status: 302, headers: { location: "/x" } }], calls: 1, outcome: "none" },
  { name: "lost, then a 400", replies: ["drop", refusal(400)], calls: 2, outcome: "unknown" },
  { name: "in flight until the attempts run out", replies: [inFlight], calls: 3, outcome: "unknown" },
  {
    name: "a split route in flight until the attempts run out",
    replies: [refusal(409, "in_flight", after0)],
    calls: 3,
    outcome: "unknown",
  },
  {
    name: "429 with a date",
    replies: [refusal(429, undefined, { "retry-after": "Wed, 23 Dec 2026 10:00:00 GMT" })],
    calls: 1,
    outcome: "none",
  },
  { name: "500 on a keyed write", replies: [refusal(500)], calls: 1, outcome: "unknown" },
  { name: "502 on a keyed write", replies: [refusal(502)], calls: 1, outcome: "unknown" },
  { name: "503 with Retry-After", replies: [refusal(503, undefined, after0)], calls: 1, outcome: "unknown" },
  { name: "504 on a keyed write", replies: [refusal(504)], calls: 1, outcome: "unknown" },
  { name: "a dropped read, then an answer", run: "getPost", replies: ["drop", ok], calls: 2 },
  { name: "a cut keyed write, then an answer", replies: ["cut", ok], calls: 2 },
  { name: "a timed out keyed write, then an answer", replies: ["hang", ok], calls: 2 },
  { name: "a dropped unkeyed write", run: "updatePost", replies: ["drop"], calls: 1, outcome: "unknown" },
  { name: "a 201 cut every time", replies: ["cut"], calls: 3, outcome: "unknown" },
  { name: "lost, then in flight twice", replies: ["drop", inFlight, inFlight], calls: 3, outcome: "unknown" },
  { name: "lost, then consumed", replies: ["drop", consumed], calls: 2, outcome: "unknown" },
  { name: "consumed alone", replies: [consumed], calls: 1, outcome: "unknown" },
  {
    name: "a 201 that is not JSON",
    replies: [{ status: 201, text: "<html>" }],
    calls: 1,
    outcome: "unknown",
  },
  { name: "an answer over 8 MiB", replies: [huge], calls: 1, outcome: "unknown" },
  {
    name: "an error body over 8 MiB",
    replies: [{ ...(huge as object), status: 400 } as Reply],
    calls: 1,
    outcome: "unknown",
  },
  {
    name: "101 Switching Protocols, ended long before the limit",
    run: "updatePost",
    replies: [{ status: 101, headers: { connection: "Upgrade", upgrade: "other" } }],
    calls: 1,
    outcome: "unknown",
    limit: 60_000,
  },
];

function input(run: NonNullable<Row["run"]>): unknown {
  if (run === "createPost") return create;
  return run === "getPost" ? ids : { ...ids, if_match: "1", body: { variants: [] } };
}

const keysOf = (server: Recorder) => new Set(server.seen.map((seen) => seen.headers["idempotency-key"]));

function expectFailure(error: Failure, row: Row, server: Recorder): void {
  expect(error.outcome).toBe(row.outcome ?? error.outcome);
  if ((row.run ?? "createPost") !== "createPost") return;
  expect(error.idempotencyKey).toBe(server.seen[0]?.headers["idempotency-key"]);
}

describe("retries", () => {
  it.each(rows)("$name", { timeout: 20_000 }, async (row) => {
    const server = await serve(...row.replies);
    const run = row.run ?? "createPost";
    const made = call(await clientFor(server.url, KEY, row.limit ?? 500), run, input(run));
    const succeeds = row.replies.at(-1) === ok;
    if (succeeds) await expect(made).resolves.toEqual({ data: { id: "p1" } });
    else expectFailure(await failureOf(made), row, server);
    expect(server.seen).toHaveLength(row.calls);
    expect(keysOf(server).size).toBe(1);
  });

  it("waits one second and then two after a lost answer, with the same key", {
    timeout: 20_000,
  }, async () => {
    const server = await serve("drop");
    const client = await clientFor(server.url);
    const started = performance.now();
    const error = await failureOf(call(client, "createPost", create, { idempotencyKey: "mine-1" }));
    expect(performance.now() - started).toBeGreaterThanOrEqual(2900);
    expect([...keysOf(server)]).toEqual(["mine-1"]);
    expect(error.idempotencyKey).toBe("mine-1");
    expect(error.outcome).toBe("unknown");
  });
});

describe("what an error says was done", () => {
  it("says nothing was done when the connection is refused", async () => {
    const closed = await recorder();
    await closed.close();
    const error = await failureOf(call(await clientFor(closed.url), "createPost", create));
    expect(error.outcome).toBe("none");
    expect(error.idempotencyKey).toBeDefined();
  });

  it("ends a dripping answer at the limit of the whole attempt", { timeout: 20_000 }, async () => {
    const server = await serve("drip");
    const client = await clientFor(server.url, KEY, 500);
    const started = performance.now();
    const error = await failureOf(call(client, "createPost", create));
    expect(performance.now() - started).toBeLessThan(8000);
    expect(server.seen).toHaveLength(3);
    expect(error.outcome).toBe("unknown");
  });

  it("says nothing was done when the name cannot be looked up", { timeout: 20_000 }, async () => {
    const client = await clientFor("https://nothing.invalid");
    const error = await failureOf(call(client, "createPost", create));
    expect(error.outcome).toBe("none");
  });

  it("ends the wait between two attempts when the signal aborts", async () => {
    const server = await serve("drop");
    const client = await clientFor(server.url);
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 300);
    const started = performance.now();
    const error = await failureOf(call(client, "createPost", create, { signal: stop.signal }));
    expect(performance.now() - started).toBeLessThan(900);
    expect(server.seen).toHaveLength(1);
    expect(error.outcome).toBe("unknown");
    expect(error.idempotencyKey).toBeDefined();
  });

  it("carries the server's status, code, message, request id and details", async () => {
    const server = await serve(refusal(422, "too_long"));
    const error = await failureOf(call(await clientFor(server.url), "createPost", create));
    const { status, code, message, requestId, details } = error;
    expect({ status, code, message, requestId, details }).toEqual({
      status: 422,
      code: "refused",
      message: "no",
      requestId: "r-1",
      details: { reason: "too_long" },
    });
  });
});

describe("what an error says to do", () => {
  it.each<[string, Record<string, unknown>, unknown[]]>([
    [
      "the next step and the page of a refusal",
      { next_step: "Do this.", fix_url: "https://example.test/w/w1/channels" },
      ["Do this.", "https://example.test/w/w1/channels"],
    ],
    ["a refusal with no page", { next_step: "Do this.", fix_url: null }, ["Do this.", null]],
    ["an answer of a server that sends neither", {}, [undefined, undefined]],
  ])("gives the caller %s", async (_name, fields, expected) => {
    const body = { error: { code: "conflict", message: "no", requestId: "r-1", ...fields } };
    const server = await serve({ status: 409, body });
    const error = await failureOf(call(await clientFor(server.url), "createPost", create));
    const said = error as unknown as { nextStep?: unknown; fixUrl?: unknown };
    expect([error.code, said.nextStep, said.fixUrl]).toEqual(["conflict", ...expected]);
  });
});

describe("a write the caller aborts", () => {
  const elsewhere = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  it.each<[string, unknown]>([
    ["another call's refused connection", elsewhere],
    ["null", null],
    ["a text", "stop"],
  ])("does not know what a write aborted in flight did, when the reason is %s", async (_name, reason) => {
    const server = await serve("hang");
    const client = await clientFor(server.url);
    const stop = new AbortController();
    const made = failureOf(call(client, "createPost", create, { signal: stop.signal }));
    await vi.waitFor(() => expect(server.seen).toHaveLength(1));
    stop.abort(reason);
    const error = await made;
    expect(error.name).toBe("ShoutoryError");
    expect(error.outcome).toBe("unknown");
    expect(error.idempotencyKey).toBe(server.seen[0]?.headers["idempotency-key"]);
    expect(server.seen).toHaveLength(1);
  });
});
