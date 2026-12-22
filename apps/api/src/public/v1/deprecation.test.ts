import { describe, expect, it } from "vitest";
import { z } from "zod";
import { offlineApp } from "../../../test/support/offline-app.js";
import { defineRoute, registeredRoutes } from "../../routes/define-route.js";
import { type Deprecation, loggedDeprecation } from "./deprecation.js";
import { openApiDocument } from "./openapi.js";

// Why a route may not declare a deprecation, or nothing. It is the rule the declared routes are held to below.
function deprecationProblem(declared: Deprecation, noticeMailExists: boolean): string | undefined {
  const from = new Date(declared.deprecatedAt);
  const sunset = Date.parse(declared.sunsetAt);
  if (Number.isNaN(from.getTime()) || Number.isNaN(sunset)) return "a date does not parse";
  if (sunset < from.setUTCFullYear(from.getUTCFullYear() + 1))
    return "the sunset is under twelve months after the deprecation";
  return noticeMailExists ? undefined : "nothing may be deprecated while no notice mail exists";
}

const DECLARED: Deprecation = {
  deprecatedAt: "2027-01-10T00:00:00Z",
  sunsetAt: "2028-02-01T00:00:00Z",
  replacement: "/api/v2/probe",
  guideUrl: "https://app.example.test/docs/developers/moving",
};
const SUNSET = Date.parse(DECLARED.sunsetAt);
const PATH = "/api/v1/probe";

// A documented route spends a rate-limit bucket in the database, which these tests do not have, so only the document
// case declares one.
function probeApp(now: number, deprecation?: Deprecation, documented = false) {
  const app = offlineApp({ now: () => now });
  defineRoute(app, {
    method: "get",
    path: PATH,
    policy: "public",
    access: "none",
    ...(documented ? { publicApi: true as const, output: z.object({ ok: z.boolean() }) } : {}),
    ...(deprecation === undefined ? {} : { deprecation }),
    handler: () => ({ ok: true }),
  });
  return app;
}

const ask = (app: ReturnType<typeof probeApp>) =>
  app.request(PATH, {}, { incoming: { socket: { remoteAddress: "192.0.2.1" } } });

const headersOf = (answer: Response) => ({
  deprecation: answer.headers.get("deprecation"),
  sunset: answer.headers.get("sunset"),
  link: answer.headers.get("link"),
});
const MARKED = {
  deprecation: `@${Date.parse(DECLARED.deprecatedAt) / 1000}`,
  sunset: "Tue, 01 Feb 2028 00:00:00 GMT",
  link: `<${DECLARED.guideUrl}>; rel="deprecation"`,
};

describe("a deprecated route", () => {
  it("says so on every answer until the sunset", async () => {
    const answer = await ask(probeApp(SUNSET - 1, DECLARED));
    expect(answer.status).toBe(200);
    expect(headersOf(answer)).toEqual(MARKED);
  });

  it.each([
    ["at the sunset", SUNSET],
    ["after the sunset", SUNSET + 86_400_000],
  ])("is gone %s and names the replacement", async (_when, now) => {
    const answer = await ask(probeApp(now, DECLARED));
    expect(answer.status).toBe(410);
    expect(headersOf(answer)).toEqual(MARKED);
    const body = (await answer.json()) as { error: { code: string; details: unknown } };
    expect(body.error.code).toBe("route_sunset");
    expect(body.error.details).toEqual({ replacement: DECLARED.replacement });
  });

  it("is marked deprecated in the document", () => {
    const paths = openApiDocument(probeApp(SUNSET - 1, DECLARED, true)) as unknown as {
      paths: Record<string, { get: { deprecated?: boolean } }>;
    };
    expect(paths.paths[PATH]?.get.deprecated).toBe(true);
  });

  it("leaves a route that declares nothing without the headers", async () => {
    const answer = await ask(probeApp(SUNSET));
    expect(answer.status).toBe(200);
    expect(headersOf(answer)).toEqual({ deprecation: null, sunset: null, link: null });
  });
});

describe("a logged call of a route", () => {
  const routes = [{ method: "GET", documentPath: PATH, deprecation: DECLARED }];
  it.each([
    ["the deprecated route", "GET", PATH, { sunset: DECLARED.sunsetAt, replacement: DECLARED.replacement }],
    ["another method of its path", "POST", PATH, undefined],
    ["a route that declares nothing", "GET", "/api/v1/other", undefined],
  ])("carries what %s declares", (_name, method, route, expected) => {
    expect(loggedDeprecation(routes, method, route)).toEqual(expected);
  });
});

describe("what may be declared", () => {
  const at = (sunsetAt: string): Deprecation => ({ ...DECLARED, sunsetAt });
  it.each([
    ["a sunset a day short of twelve months", at("2028-01-09T00:00:00Z"), true, "twelve months"],
    ["a sunset before the deprecation", at("2026-01-01T00:00:00Z"), true, "twelve months"],
    ["a date that does not parse", at("soon"), true, "date"],
    ["any route while no notice mail exists", DECLARED, false, "notice mail"],
  ])("refuses %s", (_name, deprecation, noticeMail, reason) => {
    expect(deprecationProblem(deprecation, noticeMail)).toContain(reason);
  });

  it("accepts twelve months exactly once the notice mail exists", () => {
    expect(deprecationProblem(at("2028-01-10T00:00:00Z"), true)).toBeUndefined();
  });

  it("finds nothing refused in the routes the server has", () => {
    const declared = registeredRoutes(offlineApp()).flatMap((route) =>
      route.deprecation === undefined ? [] : [deprecationProblem(route.deprecation, false)],
    );
    expect(declared).toEqual([]);
  });
});
