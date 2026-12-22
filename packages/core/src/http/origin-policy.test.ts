import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultOriginPolicy, isAllowedInTime, type OriginPolicy } from "./origin-policy.js";

const APP = "https://app.example.test";

afterEach(() => vi.useRealTimers());

describe("the default origin policy", () => {
  it.each([
    ["app", APP, true],
    ["portal", APP, true],
    ["app", `${APP}:8443`, false],
    ["portal", "http://app.example.test", false],
    ["app", `${APP}.evil.test`, false],
    ["portal", "null", false],
    ["app", "https://portal.example.test", false],
  ] as const)("on a %s route, %s is allowed: %s", async (routeClass, origin, allowed) => {
    expect(await defaultOriginPolicy(APP).isAllowed(origin, routeClass)).toBe(allowed);
  });

  it.each(["app", "portal"] as const)("builds the %s link base from the public origin only", (kind) => {
    expect(defaultOriginPolicy(APP).linkBase(kind, { organizationId: "organization-1" })).toBe(APP);
  });
});

describe("asking a policy within the deadline", () => {
  const answering = (isAllowed: OriginPolicy["isAllowed"]): OriginPolicy => ({
    isAllowed,
    linkBase: () => APP,
  });

  it("rejects when the policy throws, so no answer is ever read as an allow", async () => {
    const broken = answering(() => Promise.reject(new Error("lookup failed")));
    await expect(isAllowedInTime(broken, APP, "portal")).rejects.toThrow();
  });

  it("rejects when the policy answers later than the deadline of 2 seconds", async () => {
    vi.useFakeTimers();
    const late = answering(() => new Promise<boolean>(() => undefined));
    const outcome = expect(isAllowedInTime(late, APP, "app")).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(2000);
    await outcome;
  });
});
