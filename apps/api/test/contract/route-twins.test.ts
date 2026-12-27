import { describe, expect, it } from "vitest";
import { everyRoute } from "../support/every-route.js";
import { APP_ONLY } from "../support/route-families.js";

const writes = everyRoute().filter((route) => route.method !== "GET");
const nameOf = (route: { method: string; path: string }) => `${route.method} ${route.path}`;
const appOnly = writes.filter(
  (route) => !route.publicApi && route.policy !== "step_up" && route.policy !== "portal",
);

describe("every write of the app has a public twin or a written reason", () => {
  it("names no route without one", () => {
    const unexplained = appOnly
      .map(nameOf)
      .filter((route) => APP_ONLY.filter((family) => family.match.test(route)).length !== 1);
    expect(unexplained.sort()).toEqual([]);
  });

  it.each(APP_ONLY.map((family) => [family.name, family] as const))(
    "the family %s still has a route",
    (_name, family) => {
      expect(appOnly.map(nameOf).some((route) => family.match.test(route))).toBe(true);
      expect(family.reason).not.toBe("");
    },
  );
});
