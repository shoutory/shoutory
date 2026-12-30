import { describe, expect, it } from "vitest";
import type { EgressRequest, EgressResponse } from "./client.js";
import { EgressError, type EgressErrorClass, isPolicyRefusal, wrapNetworkError } from "./errors.js";
import { fetchOf } from "./fetch-adapter.js";

const body = (text: string) => new TextEncoder().encode(text);

describe("fetchOf", () => {
  it("passes the request to the egress call and answers a Response from its status, headers and body", async () => {
    const seen: EgressRequest[] = [];
    const answer: EgressResponse = {
      status: 201,
      headers: { "content-type": "application/json", "retry-after": "5", "x-many": ["a", "b"] },
      body: body('{"id":"p1"}'),
      url: "https://api.fixture.example/v1/posts",
    };
    const signal = new AbortController().signal;
    const send = fetchOf(async (request) => {
      seen.push(request);
      return answer;
    });
    const reply = await send("https://api.fixture.example/v1/posts", {
      method: "POST",
      headers: { "idempotency-key": "k-1" },
      body: '{"text":"hi"}',
      signal,
    });
    expect([reply.status, reply.ok, reply.headers.get("retry-after"), reply.headers.get("x-many")]).toEqual([
      201,
      true,
      "5",
      "a, b",
    ]);
    expect(await reply.json()).toEqual({ id: "p1" });
    expect(seen[0]).toMatchObject({
      url: "https://api.fixture.example/v1/posts",
      method: "POST",
      headers: { "idempotency-key": "k-1" },
      body: '{"text":"hi"}',
      signal,
    });
  });

  it("passes a binary body and the call's own timeout to the egress call", async () => {
    const seen: EgressRequest[] = [];
    const send = fetchOf(
      async (request) => {
        seen.push(request);
        return { status: 200, headers: {}, body: new Uint8Array(), url: request.url };
      },
      { timeoutMs: 300_000 },
    );
    await send("https://social.example/api/v2/media", { method: "POST", body: new Uint8Array([1, 2, 3]) });
    expect(seen[0]?.body).toEqual(new Uint8Array([1, 2, 3]));
    expect(seen[0]?.timeoutMs).toBe(300_000);
  });

  it("refuses a body it cannot carry rather than dropping it", async () => {
    const send = fetchOf(async ({ url }) => ({ status: 200, headers: {}, body: new Uint8Array(), url }));
    const form = new FormData();
    await expect(send("https://social.example/x", { method: "POST", body: form })).rejects.toThrow(/body/);
  });

  it.each([204, 304])("answers a %i with no body as a Response without one", async (status) => {
    const send = fetchOf(async ({ url }) => ({ status, headers: {}, body: new Uint8Array(), url }));
    expect((await send("https://api.fixture.example/v1/x")).status).toBe(status);
  });
});

describe("fetchOf options", () => {
  it.each([
    ["followRedirects false", { followRedirects: false }, { followRedirects: false }],
    ["a size bound", { maxBytes: 65_536 }, { maxBytes: 65_536 }],
  ] as const)("hands %s to the egress call", async (_title, options, expected) => {
    const seen: EgressRequest[] = [];
    const send = fetchOf(async (request) => {
      seen.push(request);
      return { status: 200, headers: {}, body: new Uint8Array(), url: request.url };
    }, options);
    await send("https://idp.fixture.example/.well-known/openid-configuration");
    expect(seen[0]).toMatchObject(expected);
  });
});

describe("fetchOf failures", () => {
  // [the egress failure, the error an adapter classifies]: nothing of the original travels on
  const FAILURES: [EgressErrorClass, "none" | "possible", { name?: string; code?: string }][] = [
    ["connect", "none", { code: "ECONNREFUSED" }],
    ["blocked_address", "none", { code: "ECONNREFUSED" }],
    ["timeout", "possible", { name: "TimeoutError" }],
    ["network", "possible", { code: "ECONNRESET" }],
  ];
  it.each(FAILURES)(
    "rethrows an egress %s (effect %s) as an error the adapter classifies",
    async (klass, effect, shape) => {
      const send = fetchOf(async () => {
        throw new EgressError({ class: klass, host: "api.fixture.example", effect });
      });
      const error = await send("https://api.fixture.example/v1/posts", { method: "POST" }).catch(
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(EgressError);
      if (shape.name !== undefined) expect((error as Error).name).toBe(shape.name);
      if (shape.code !== undefined)
        expect(((error as Error).cause as { code?: string }).code).toBe(shape.code);
      expect((error as Error).message).not.toContain("api.fixture.example");
    },
  );
});

// What a caller that only sees the adapter's error reads: "refused" means nothing was sent.
describe("fetchOf causes", () => {
  it.each([
    ["ECONNREFUSED", "ECONNREFUSED"],
    ["CERT_HAS_EXPIRED", "ECONNREFUSED"],
    ["ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC", "ECONNRESET"],
  ])("a %s failure reaches the caller as %s", async (code, seen) => {
    const send = fetchOf(async () => {
      const failed = Object.assign(new Error("failed"), { code, syscall: "connect" });
      throw wrapNetworkError(failed, "api.fixture.example");
    });
    const error = await send("https://api.fixture.example/v1/posts", { method: "POST" }).catch(
      (e: unknown) => e,
    );
    expect(((error as Error).cause as { code?: string }).code).toBe(seen);
  });

  // A caller that must tell an oversize answer from a lost connection reads the class; the code stays.
  it.each([
    ["size_exceeded", "possible"],
    ["network", "possible"],
    ["redirect_refused", "possible"],
  ] as const)(
    "an egress %s keeps its class on the reset, and is no policy refusal",
    async (klass, effect) => {
      const send = fetchOf(async () => {
        throw new EgressError({ class: klass, host: "api.fixture.example", effect });
      });
      const error = await send("https://api.fixture.example/v1/posts").catch((e: unknown) => e);
      expect((error as Error).cause).toEqual({ code: "ECONNRESET", egress: klass });
      expect(isPolicyRefusal(error)).toBe(false);
    },
  );

  // The one thing besides the code that travels on: whether the operator policy refused the address, so a connect can
  // answer "address not allowed" for it and nothing more specific than that for an unreachable host.
  it.each([
    ["blocked_address", true],
    ["blocked_url", true],
    ["host_not_allowed", true],
    ["connect", false],
    ["dns", false],
    ["timeout", false],
  ] as [EgressErrorClass, boolean][])("an egress %s is a policy refusal: %s", async (klass, refused) => {
    const send = fetchOf(async () => {
      throw new EgressError({
        class: klass,
        host: "social.example",
        effect: klass === "timeout" ? "possible" : "none",
      });
    });
    expect(isPolicyRefusal(await send("https://social.example/").catch((e: unknown) => e))).toBe(refused);
  });
});
