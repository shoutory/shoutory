import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  ACCESS_PREFIX,
  accessTokenHash,
  generateAccessTokenBody,
  generateRefreshTokenBody,
  OAUTH_ACCESS_PATTERN,
  OAUTH_REFRESH_PATTERN,
  REFRESH_PREFIX,
  storedHashOf,
} from "./tokens.js";

vi.mock("node:crypto", async (original) => {
  const actual = await original<typeof import("node:crypto")>();
  return { ...actual, randomBytes: vi.fn(actual.randomBytes) };
});

describe("the token format", () => {
  it("a token is its prefix, 256 bits from randomBytes and a checksum, and matches the published pattern", () => {
    const body = generateAccessTokenBody();
    expect(`${ACCESS_PREFIX}${body}`).toMatch(OAUTH_ACCESS_PATTERN);
    expect(`${REFRESH_PREFIX}${generateRefreshTokenBody()}`).toMatch(OAUTH_REFRESH_PATTERN);
    expect(accessTokenHash(`${ACCESS_PREFIX}${body}`)).toBe(storedHashOf(body));
    expect(new Set(Array.from({ length: 50 }, generateAccessTokenBody)).size).toBe(50);
  });

  it("the secret is 32 bytes from the system random source", () => {
    vi.mocked(randomBytes).mockClear();
    generateRefreshTokenBody();
    expect(vi.mocked(randomBytes)).toHaveBeenCalledWith(32);
  });

  it.each([
    ["no prefix", () => generateAccessTokenBody()],
    ["the refresh prefix", () => `${REFRESH_PREFIX}${generateAccessTokenBody()}`],
    ["a flipped secret character", () => `${ACCESS_PREFIX}${flip(generateAccessTokenBody())}`],
    ["a short token", () => `${ACCESS_PREFIX}${randomBytes(8).toString("base64url")}`],
    ["trailing text", () => `${ACCESS_PREFIX}${generateAccessTokenBody()}x`],
    ["an empty string", () => ""],
  ])("%s is refused before any lookup", (_name, make) => {
    expect(accessTokenHash(make())).toBeUndefined();
  });
});

function flip(body: string): string {
  return `${body[0] === "A" ? "B" : "A"}${body.slice(1)}`;
}
