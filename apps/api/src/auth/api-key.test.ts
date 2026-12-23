import { readFileSync } from "node:fs";
import { SealedSecret } from "@shoutory/core/crypto";
import { describe, expect, it } from "vitest";
import { API_KEY_PATTERN, generateApiKey, keyDigest, parseApiKey } from "./api-key.js";

const sample = generateApiKey();
const flip = (text: string, at: number): string =>
  `${text.slice(0, at)}${text[at] === "A" ? "B" : "A"}${text.slice(at + 1)}`;

describe("the documented shape of a key", () => {
  it("is the pattern the server checks, without its start and end marks", () => {
    const docs = readFileSync(new URL("../../../../docs/developers/mcp.md", import.meta.url), "utf8");
    const shown = /`(shy_[^`\n]*\{[^`\n]*)`/.exec(docs)?.[1];
    expect(`^${shown}$`).toBe(API_KEY_PATTERN.source);
  });
});

describe("parseApiKey", () => {
  it("returns the public id and the secret part of a generated key, and nothing of the checksum", () => {
    const parsed = parseApiKey(sample.key);
    expect(parsed).toEqual({ publicId: sample.publicId, secret: sample.secret });
    expect(sample.key.startsWith(`shy_${sample.publicId}_${sample.secret}`)).toBe(true);
    expect(Buffer.from(sample.secret, "base64url").length).toBeGreaterThanOrEqual(32);
  });

  it.each([
    ["a wrong checksum", flip(sample.key, sample.key.length - 1)],
    ["a changed secret under the old checksum", flip(sample.key, sample.key.length - 10)],
    ["a wrong prefix", sample.key.replace("shy_", "shx_")],
    ["an upper-case prefix", sample.key.replace("shy_", "SHY_")],
    [
      "a public id with a character outside base32",
      sample.key.replace(sample.publicId, `1${sample.publicId.slice(1)}`),
    ],
    ["a public id one character short", sample.key.replace(sample.publicId, sample.publicId.slice(1))],
    ["a public id one character long", sample.key.replace(sample.publicId, `A${sample.publicId}`)],
    ["a missing separator", sample.key.replace(`${sample.publicId}_`, sample.publicId)],
    ["a secret one character short", sample.key.slice(0, -7) + sample.key.slice(-6)],
    ["trailing text", `${sample.key}x`],
    ["leading space", ` ${sample.key}`],
    ["a trailing newline", `${sample.key}\n`],
    ["an embedded null", `${sample.key.slice(0, 20)}\u0000${sample.key.slice(21)}`],
    ["the empty string", ""],
    ["the prefix alone", "shy_"],
    ["a very long value", `shy_${"A".repeat(100_000)}`],
  ])("refuses %s before any lookup", (_name, text) => {
    expect(parseApiKey(text)).toBeUndefined();
  });
});

describe("the generator and the documented pattern", () => {
  it("makes 1000 distinct keys that the pattern matches and the parser accepts", () => {
    const keys = Array.from({ length: 1000 }, () => generateApiKey());
    expect(new Set(keys.map((k) => k.key)).size).toBe(1000);
    for (const k of keys) {
      expect(API_KEY_PATTERN.test(k.key)).toBe(true);
      expect(parseApiKey(k.key)?.publicId).toBe(k.publicId);
    }
  });

  it.each(["shy_", "shy_AAAA_", `${sample.key}!`, sample.key.toLowerCase()])(
    "the pattern does not match %s",
    (text) => {
      expect(API_KEY_PATTERN.test(text)).toBe(false);
    },
  );
});

describe("keyDigest", () => {
  const pepper = new SealedSecret("api-key-pepper-for-tests-0123456789ab");
  it("is 32 bytes, repeatable, and different for another secret or another pepper", () => {
    const first = keyDigest(pepper, sample.secret);
    expect(first).toBeInstanceOf(Buffer);
    expect(first.length).toBe(32);
    expect(keyDigest(pepper, sample.secret).equals(first)).toBe(true);
    expect(keyDigest(pepper, generateApiKey().secret).equals(first)).toBe(false);
    expect(
      keyDigest(new SealedSecret("another-pepper-for-tests-0123456789ab"), sample.secret).equals(first),
    ).toBe(false);
  });
});
