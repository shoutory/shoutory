import { errorCodeSchema } from "@shoutory/core/errors";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { errorEnvelope } from "../../src/public/v1/envelope.js";
import { documentText, openApiDocument } from "../../src/public/v1/openapi.js";
import { offlineApp } from "../support/offline-app.js";

const ITEM = z.object({ id: z.string(), title: z.string() });

// Regenerate the checked-in file with `pnpm --filter @shoutory/api openapi:write` after a deliberate change.
describe("the public API document", () => {
  it("is the checked-in file, byte for byte, with its keys in order", async () => {
    await expect(documentText(openApiDocument(offlineApp()))).toMatchFileSnapshot("../../openapi/v1.json");
  });

  it("states the closed list of error codes the code answers with", () => {
    const document = openApiDocument(offlineApp()) as {
      components: {
        schemas: { Error: { properties: { error: { properties: { code: { enum: string[] } } } } } };
      };
    };
    expect(document.components.schemas.Error.properties.error.properties.code.enum).toEqual([
      ...errorCodeSchema.options,
    ]);
  });
});

// What a refusal may carry: strings, booleans and lists of strings, setting issues or blocking work.
describe("the error details of the public API", () => {
  const ISSUE = { variant: 1, key: "setting_name", reason: "too_long" };
  const BLOCKING = {
    kind: "operation",
    id: "op-1",
    post_id: "post-1",
    channel_name: "main",
    state: "queued",
  };
  it.each([
    ["a string", "text", true],
    ["a boolean", false, true],
    ["a list of strings", ["a", "b"], true],
    ["a list of setting issues", [ISSUE], true],
    ["a list of blocking operations", [BLOCKING], true],
    ["a number", 7, false],
    ["a nested object", { inner: "x" }, false],
    ["null", null, false],
    ["a list with a number", ["a", 1], false],
    ["an issue with a column the schema does not name", [{ ...ISSUE, extra: "x" }], false],
  ])("describes error details as an open object of the closed value types: %s", (_name, value, accepted) => {
    const parsed = errorEnvelope.safeParse({
      error: { code: "conflict", message: "m", requestId: "r", details: { field: value } },
    });
    expect(parsed.success).toBe(accepted);
    if (parsed.success) expect(parsed.data.error.details).toEqual({ field: value });
  });

  it("states the details of an error as an object with values of five types in the document", () => {
    const document = openApiDocument(offlineApp()) as {
      components: { schemas: { Error: { properties: { error: { properties: { details: unknown } } } } } };
    };
    const details = document.components.schemas.Error.properties.error.properties.details as {
      type: string;
      additionalProperties: { anyOf: unknown[] };
    };
    expect(details.type).toBe("object");
    expect(details.additionalProperties.anyOf).toHaveLength(5);
  });
});

describe("the public API document of flagged routes", () => {
  it("lists a flagged route and leaves out a route that is not flagged, which still answers", async () => {
    const app = offlineApp({
      routes: ({ defineRoute: register }) => {
        register({
          method: "get",
          path: "/api/v1/fixture/listed",
          policy: "public",
          access: "none",
          publicApi: true,
          output: ITEM,
          meta: { summary: "A listed route" },
          handler: () => ({ id: "x", title: "y" }),
        });
        register({
          method: "get",
          path: "/api/v1/fixture/hidden",
          policy: "public",
          access: "none",
          handler: () => ({ internal: true }),
        });
      },
    });
    const document = openApiDocument(app) as { paths: Record<string, unknown> };
    expect(Object.keys(document.paths)).toEqual(["/api/v1/fixture/listed"]);
    expect(app.routes.some((route) => route.path === "/api/v1/fixture/hidden")).toBe(true);
  });
});
