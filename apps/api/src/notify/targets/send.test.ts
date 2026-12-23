import { describe, expect, it, vi } from "vitest";
import type { Logger } from "../../logging/logger.js";
import { sendToTarget, type TargetFetch } from "./send.js";

// What one send turns into: a rate limit waits the time the chat says in any of its three ways, or a minute when it says
// nothing readable; only an error of the egress client is mapped, and anything else is logged by class and refused.
const NOW = Date.parse("2026-12-06T10:00:00Z");
const logger = () =>
  ({ error: vi.fn(), warn: vi.fn(), info: vi.fn() }) as unknown as Logger & {
    error: ReturnType<typeof vi.fn>;
  };
const body = (value: unknown) =>
  new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));
const answer =
  (status: number, headers: Record<string, string> = {}, text: unknown = ""): TargetFetch =>
  async ({ url }) => ({ status, headers, body: body(text), url });
const send = (fetcher: TargetFetch, log = logger()) =>
  sendToTarget(fetcher, "slack", "https://hooks.slack.com/services/T0000TEST/B0000TEST/x", "text", {
    logger: log,
    now: () => NOW,
  });

describe("a rate limited answer", () => {
  it.each([
    ["seconds in the header", answer(429, { "retry-after": "30" }), 30],
    ["an HTTP date in the header", answer(429, { "retry-after": "Sun, 06 Dec 2026 10:01:30 GMT" }), 90],
    ["fractional seconds in the header", answer(429, { "retry-after": "1.5" }), 2],
    ["a date that has passed", answer(429, { "retry-after": "Sun, 06 Dec 2026 09:00:00 GMT" }), 1],
    [
      "the retry time of a Telegram body",
      answer(429, {}, { ok: false, error_code: 429, parameters: { retry_after: 17 } }),
      17,
    ],
    ["no header and no body", answer(429), 60],
    ["a header that is not readable", answer(429, { "retry-after": "soon" }, "not json"), 60],
  ])("waits as the answer says: %s", async (_name, fetcher, seconds) => {
    expect(await send(fetcher)).toEqual({ result: "rate_limited", retryAfter: seconds });
  });
});

describe("what is not an error of the egress client", () => {
  it("is logged by its class name and refused with no text of the original, which may hold the address", async () => {
    const log = logger();
    const failing: TargetFetch = () => {
      throw new TypeError("request to https://hooks.slack.com/services/T0000TEST/B0000TEST/x failed");
    };
    const refused = await send(failing, log).then(
      () => undefined,
      (error: unknown) => error as Error,
    );
    expect(refused?.message).not.toContain("hooks.slack.com");
    expect(refused?.cause).toBeUndefined();
    expect(JSON.stringify(log.error.mock.calls)).toContain("TypeError");
    expect(JSON.stringify(log.error.mock.calls)).not.toContain("hooks.slack.com");
  });
});
