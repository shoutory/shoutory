import { inspect } from "node:util";
import { AiError, type AiTextRequest } from "@shoutory/core/ai";
import { SealedSecret } from "@shoutory/core/crypto";
import { EgressError, type EgressErrorClass } from "@shoutory/provider-sdk/egress/errors";
import { fetchOf } from "@shoutory/provider-sdk/egress/fetch-adapter";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAiProvider } from "./vercel-adapter.js";

const KEY = "ai-key-canary-0001";
const PROMPT = "request-body-canary-0001";
const request: AiTextRequest = {
  model: "model-a",
  instruction: "shorten this",
  body: PROMPT,
  maxOutputTokens: 100,
};
const spellings = (value: string) => [
  value,
  encodeURIComponent(value),
  Buffer.from(value).toString("hex"),
  Buffer.from(value).toString("base64"),
  JSON.stringify(value).slice(1, -1),
];
const providerWith = (answer: typeof fetch) =>
  createAiProvider({
    kind: "openai_compatible",
    baseURL: "https://llm.example.test/v1",
    apiKey: new SealedSecret(KEY),
    fetch: answer,
  });

afterEach(() => vi.unstubAllGlobals());

const failureOf = async (answer: typeof fetch, asked: AiTextRequest = request) =>
  (await providerWith(answer)
    .generateText(asked)
    .then(
      () => undefined,
      (error: unknown) => error,
    )) as AiError;
const replying = (status: number, body = "{}"): typeof fetch =>
  vi.fn<typeof fetch>(
    async () => new Response(body, { status, headers: { "content-type": "application/json" } }),
  );
const throwing =
  (egress: EgressErrorClass): typeof fetch =>
  (input, init) =>
    fetchOf(async () => {
      throw new EgressError({ class: egress, host: "llm.example.test", effect: "possible" });
    })(input, init);

describe("why an AI call failed", () => {
  it.each([
    ["timed_out", throwing("timeout")],
    ["answer_too_large", throwing("size_exceeded")],
    ["blocked_address", throwing("blocked_address")],
    ["redirect", throwing("redirect_refused")],
    ["unreachable", throwing("network")],
    ["rejected_key", replying(401)],
    ["rejected_key", replying(403)],
    ["rate_limited", replying(429)],
    ["unreachable", replying(503)],
    ["bad_answer", replying(200, "not json")],
  ] as const)(
    "an abort, a time-out and an answer too large each give their own error class: %s",
    async (errorClass, answer) => {
      expect((await failureOf(answer)).errorClass).toBe(errorClass);
    },
  );

  it("an abort, a time-out and an answer too large each give their own error class: aborted", async () => {
    const stop = new AbortController();
    // The caller gives up while the request is on its way.
    const answer: typeof fetch = async (_input, init) => {
      stop.abort();
      throw init?.signal?.reason;
    };
    expect((await failureOf(answer, { ...request, signal: stop.signal })).errorClass).toBe("aborted");
  });

  it("a bare 400 is not a safety block", async () => {
    const failure = await failureOf(replying(400));
    expect([failure.errorClass, failure.status]).toEqual(["bad_answer", 400]);
  });
});

describe("the token counts of an answer", () => {
  const answering = (usage: object | undefined) =>
    replying(
      200,
      JSON.stringify({
        id: "r1",
        model: "model-a",
        choices: [{ index: 0, message: { role: "assistant", content: "short" }, finish_reason: "stop" }],
        ...(usage ? { usage } : {}),
      }),
    );

  it.each([
    ["a server that leaves usage out", undefined, { inputTokens: null, outputTokens: null }],
    [
      "a server that sends the input count only",
      { prompt_tokens: 3 },
      { inputTokens: 3, outputTokens: null },
    ],
    [
      "a server that sends the output count only",
      { completion_tokens: 2 },
      { inputTokens: null, outputTokens: 2 },
    ],
    [
      "a server that counts zero",
      { prompt_tokens: 0, completion_tokens: 0 },
      { inputTokens: 0, outputTokens: 0 },
    ],
  ])("a count the provider did not report is null, never 0: %s", async (_title, usage, expected) => {
    const result = await providerWith(answering(usage)).generateText(request);
    expect(result.usage).toEqual(expected);
  });
});

describe("what is refused before egress", () => {
  it.each([
    ["a body over 20000 characters", { body: "a".repeat(20_001) }, "refused_input"],
    ["an instruction over 5000 characters", { instruction: "a".repeat(5001) }, "refused_input"],
  ] as const)("inputs over the cap are refused before egress: %s", async (_title, over, errorClass) => {
    const answer = replying(200);
    expect((await failureOf(answer, { ...request, ...over })).errorClass).toBe(errorClass);
    expect(answer).not.toHaveBeenCalled();
  });

  it.each(["line\nbreak", "trailing-break\n", "accent-é", " padded", ""])(
    "a key that is no header value is refused before egress: %j",
    async (key) => {
      const answer = replying(200);
      const provider = createAiProvider({
        kind: "openai",
        baseURL: "https://api.openai.com/v1",
        apiKey: new SealedSecret(key),
        fetch: answer,
      });
      await expect(provider.generateText(request)).rejects.toMatchObject({ errorClass: "rejected_key" });
      await expect(provider.listModels()).rejects.toMatchObject({ errorClass: "rejected_key" });
      expect(answer).not.toHaveBeenCalled();
    },
  );
});

describe("what an AI call gives away", () => {
  it("a fetch that throws an error quoting the key gives an AiError with no cause and no key", async () => {
    const answer: typeof fetch = async (_input, init) => {
      const sent = JSON.stringify([...new Headers(init?.headers)]);
      throw new Error(`connect failed after ${sent}`, { cause: new Error(`while sending ${sent} ${KEY}`) });
    };
    const failure = await providerWith(answer)
      .generateText(request)
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(failure).toBeInstanceOf(AiError);
    const error = failure as AiError;
    expect(error.cause).toBeUndefined();
    expect(error.errorClass).toBe("unreachable");
    const shown = `${error.body}\n${error.message}\n${error.stack}\n${inspect(error, { depth: 6 })}`;
    for (const form of spellings(KEY)) expect(shown).not.toContain(form);
  });

  it("provider error body is capped and redacted, the key and request body absent", async () => {
    // A provider that quotes the key and the request back, in an answer far past the cap.
    const answer: typeof fetch = async (_input, init) =>
      new Response(
        JSON.stringify({ error: { message: `bad key ${KEY} for ${String(init?.body)}${"x".repeat(9000)}` } }),
        { status: 500, headers: { "content-type": "application/json" } },
      );
    const failure = await providerWith(answer)
      .generateText(request)
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(failure).toBeInstanceOf(AiError);
    const error = failure as AiError;
    expect(Buffer.byteLength(error.body)).toBeLessThanOrEqual(4096);
    expect(error.status).toBe(500);
    expect(error.cause).toBeUndefined();
    const shown = `${error.body}\n${error.message}\n${error.stack}\n${inspect(error, { depth: 6 })}`;
    for (const form of [...spellings(KEY), ...spellings(PROMPT)]) expect(shown).not.toContain(form);
  });

  it("a file part with a URL is refused, nothing is downloaded", async () => {
    const injected = vi.fn<typeof fetch>(async () => new Response("{}"));
    const global = vi.fn<typeof fetch>(async () => new Response("{}"));
    vi.stubGlobal("fetch", global);
    const withUrl = {
      ...request,
      files: [{ mediaType: "image/png", data: new URL("https://files.example.test/a.png") }],
    } as unknown as AiTextRequest;
    await expect(providerWith(injected).generateText(withUrl)).rejects.toBeInstanceOf(AiError);
    expect(injected).not.toHaveBeenCalled();
    expect(global).not.toHaveBeenCalled();
  });
});
