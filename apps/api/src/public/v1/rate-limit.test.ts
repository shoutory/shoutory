import { describe, expect, it } from "vitest";
import { type Reading, rateLimitHeaders } from "./rate-limit.js";

describe("the X- fields of the limit headers", () => {
  it("state the reset as the seconds until the tightest bucket is full again", () => {
    const readings: Reading[] = [
      { name: "ip", capacity: 300, windowSeconds: 60, remaining: 150 },
      { name: "api_user", capacity: 1200, windowSeconds: 60, remaining: 1200 },
    ];
    expect(rateLimitHeaders(readings)["X-RateLimit-Reset"]).toBe("30");
  });
});
