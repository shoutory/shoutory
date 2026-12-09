import { describe, expect, it } from "vitest";
import { redactUrl } from "./redact-url.js";

describe("the query names redactUrl replaces the value of", () => {
  it.each([
    "api_key",
    "apikey",
    "api-key",
    "x-api-key",
    "access_token",
    "access-token",
    "auth_token",
    "auth-token",
    "authorization",
    "bearer",
    "API-KEY",
  ])("%s", (name) => {
    expect(redactUrl(`/page?${name}=value-0001&next=%2F`)).toBe(`/page?${name}=REDACTED&next=%2F`);
  });
});
