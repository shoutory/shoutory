import { randomBytes, randomUUID } from "node:crypto";
import { open, SealedSecret, seal } from "@shoutory/core/crypto";
import { EnvKeyProvider } from "@shoutory/core/keys";
import type { EgressRequest, EgressResponse } from "@shoutory/provider-sdk/egress";
import { EgressError } from "@shoutory/provider-sdk/egress/errors";
import { describe, expect, it } from "vitest";
import { createLogger } from "../logging/logger.js";
import { type ShortenerConfig, shortenerKeyAad, shortenUrl } from "./shortener.js";

const KEYS = new EnvKeyProvider({
  SHOUTORY_ACTIVE_KEY_ID: "k1",
  SHOUTORY_KEK_K1: Buffer.alloc(32, 7).toString("base64"),
});
const WORKSPACE = randomUUID();
const CONFIG = randomUUID();
const KEY_VALUE = "shortener-key-unit-1";

describe("the sealed shortener key", () => {
  const salt = randomBytes(32);
  const stored = seal(KEY_VALUE, shortenerKeyAad(WORKSPACE, CONFIG, 1), KEYS, salt);

  it("opens under its own workspace, config id, kind and generation", () => {
    expect(open(stored, shortenerKeyAad(WORKSPACE, CONFIG, 1), KEYS, salt).expose()).toBe(KEY_VALUE);
  });

  it.each([
    ["another workspace", shortenerKeyAad(randomUUID(), CONFIG, 1), salt],
    ["another config id", shortenerKeyAad(WORKSPACE, randomUUID(), 1), salt],
    [
      "another kind",
      { ...shortenerKeyAad(WORKSPACE, CONFIG, 1), credentialKind: "bot_token" as const },
      salt,
    ],
    ["another generation", shortenerKeyAad(WORKSPACE, CONFIG, 2), salt],
    ["another workspace salt", shortenerKeyAad(WORKSPACE, CONFIG, 1), randomBytes(32)],
  ])("does not open under %s", (_what, aad, withSalt) => {
    expect(() => open(stored, aad, KEYS, withSalt)).toThrow();
  });
});

const config = (over: Partial<ShortenerConfig> = {}): ShortenerConfig => ({
  id: CONFIG,
  endpoint: "https://sho.example.test/v1/shorten",
  urlField: "long_url",
  authHeader: "authorization",
  path: ["link"],
  key: new SealedSecret(KEY_VALUE),
  ...over,
});
const json = (value: unknown, status = 200): EgressResponse => ({
  status,
  headers: {},
  body: new TextEncoder().encode(JSON.stringify(value)),
  url: "https://sho.example.test/v1/shorten",
});
const LONG = "https://news.example.test/a/long/path";

async function call(c: ShortenerConfig, answer: () => EgressResponse | Promise<EgressResponse>) {
  const sent: EgressRequest[] = [];
  const lines: string[] = [];
  const logger = createLogger({ secrets: [KEY_VALUE], stream: { write: (line) => lines.push(line) } });
  const result = await shortenUrl(
    c,
    async (request) => {
      sent.push(request);
      return answer();
    },
    LONG,
    { timeoutMs: 4321, logger },
  );
  return { result, sent, lines };
}

describe("one shortener call", () => {
  it("posts the long URL in the configured field with the key as a Bearer value", async () => {
    const { result, sent } = await call(config(), () => json({ link: "https://s.example.test/a" }));
    expect(result).toEqual({ verdict: "ok", shortUrl: "https://s.example.test/a" });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      url: "https://sho.example.test/v1/shorten",
      method: "POST",
      headers: { authorization: `Bearer ${KEY_VALUE}` },
      timeoutMs: 4321,
      maxBytes: 65_536,
    });
    expect(JSON.parse(String(sent[0]?.body))).toEqual({ long_url: LONG });
  });

  it("sends the key raw in x-api-key and uses the configured field and path", async () => {
    const { result, sent } = await call(
      config({ authHeader: "x-api-key", urlField: "originalURL", path: ["data", "short"] }),
      () => json({ data: { short: "https://s.example.test/b" } }),
    );
    expect(result.verdict).toBe("ok");
    expect(sent[0]?.headers).toMatchObject({ "x-api-key": KEY_VALUE });
    expect(sent[0]?.headers?.authorization).toBeUndefined();
    expect(JSON.parse(String(sent[0]?.body))).toEqual({ originalURL: LONG });
  });

  it.each([
    ["a 500", () => json({ link: "https://s.example.test/a" }, 500), "bad_status"],
    ["a 401", () => json({}, 401), "key_refused"],
    ["a 403", () => json({}, 403), "key_refused"],
    ["a missing path", () => json({ other: 1 }), "bad_path"],
    ["a number at the path", () => json({ link: 12 }), "bad_path"],
    ["a javascript link", () => json({ link: "javascript:alert(1)" }), "bad_path"],
    ["a link with a space", () => json({ link: "https://s.example.test/a b" }), "bad_path"],
    ["a link over 2048 characters", () => json({ link: `https://s.test/${"a".repeat(2100)}` }), "bad_path"],
    [
      "an answer that is not JSON",
      () => ({ ...json(""), body: new TextEncoder().encode("<html>") }),
      "bad_path",
    ],
  ])("%s is a failure: %s", async (_what, answer, verdict) => {
    expect((await call(config(), answer)).result).toEqual({ verdict });
  });

  it.each([
    ["a blocked address", new EgressError({ class: "blocked_address", host: "h" }), "refused"],
    ["an invalid URL", new EgressError({ class: "invalid_url", host: "h" }), "refused"],
    ["a redirect that is refused", new EgressError({ class: "redirect_refused", host: "h" }), "refused"],
    ["a timeout", new EgressError({ class: "timeout", host: "h" }), "timeout"],
    ["a refused connection", new EgressError({ class: "connect", host: "h" }), "timeout"],
  ])("%s is %s and never throws", async (_what, error, verdict) => {
    const { result } = await call(config(), () => {
      throw error;
    });
    expect(result).toEqual({ verdict });
  });
});

describe("what one shortener call reports", () => {
  it("lets an error that is not an egress error propagate", async () => {
    await expect(
      call(config(), () => {
        throw new TypeError("a defect");
      }),
    ).rejects.toThrow("a defect");
  });

  it("logs one line with the host class and the verdict, and nothing of the URL, key or body", async () => {
    const { lines } = await call(config(), () => json({ link: "https://s.example.test/secret-short" }));
    expect(lines).toHaveLength(1);
    const line = JSON.parse(lines[0] ?? "{}");
    expect(line).toMatchObject({ msg: "shortener call", hostClass: "name", verdict: "ok" });
    for (const hidden of [KEY_VALUE, "sho.example.test", "news.example.test", "secret-short"]) {
      expect(lines[0]).not.toContain(hidden);
    }
  });
});
