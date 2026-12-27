import { tmpdir } from "node:os";
import { errorCodeSchema } from "@shoutory/core/errors";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { registeredRoutes } from "../../src/http/define-route.js";
import { errorEnvelope } from "../../src/public/v1/envelope.js";
import { documentText, openApiDocument } from "../../src/public/v1/openapi.js";
import { createFsDriver } from "../../src/storage/fs-driver.js";
import { offlineApp } from "../support/offline-app.js";

const ITEM = z.object({ id: z.string(), title: z.string() });
// Routes that need a collaborator are registered only when it is given, so the document app gives them all.
const webhooks = { fetch: () => Promise.reject(new Error("unused")), lookup: () => Promise.resolve([]) };
// The import route exists only with a fetch; the document never runs it.
const mediaImportFetch = () => Promise.reject(new Error("the document fetches nothing"));
const documentApp = () => offlineApp({ storage: createFsDriver(tmpdir()), webhooks, mediaImportFetch });

// Regenerate the checked-in file with `pnpm --filter @shoutory/api openapi:write` after a deliberate change.
describe("the public API document", () => {
  it("is the checked-in file, byte for byte, with its keys in order", async () => {
    await expect(documentText(openApiDocument(documentApp()))).toMatchFileSnapshot("../../openapi/v1.json");
  });

  it("states the closed list of error codes the code answers with", () => {
    const document = openApiDocument(documentApp()) as {
      components: {
        schemas: { Error: { properties: { error: { properties: { code: { enum: string[] } } } } } };
      };
    };
    expect(document.components.schemas.Error.properties.error.properties.code.enum).toEqual([
      ...errorCodeSchema.options,
    ]);
  });
});

// The document is built from an app with a storage driver, so the media routes are part of it, and it lists every
// route the app serves as public API, with how a caller proves itself and the headers a route reads.
type Operation = {
  operationId?: string;
  parameters?: { in: string; name: string; required?: boolean }[];
  security?: Record<string, unknown>[];
  responses: Record<string, unknown>;
};
const documented = () =>
  openApiDocument(documentApp()) as {
    paths: Record<string, Record<string, Operation>>;
    components: { securitySchemes?: Record<string, { type: string; scheme?: string }> };
  };
const headerNames = (operation: Operation | undefined) =>
  (operation?.parameters ?? []).filter((p) => p.in === "header").map((p) => p.name);

describe("what the document lists", () => {
  it("has an operation for every route registered as public API", () => {
    const { paths } = documented();
    const missing = registeredRoutes(documentApp())
      .filter((route) => route.publicApi)
      .map((route) => `${route.method} ${route.documentPath}`)
      .filter((key) => {
        const [method, path] = key.split(" ");
        return !paths[path as string]?.[(method as string).toLowerCase()];
      });
    expect(missing).toEqual([]);
  });

  it("gives every operation a name of its own, which the SDKs use as the method name", () => {
    const operations = Object.values(documented().paths).flatMap((path) => Object.values(path));
    const names = operations.map((operation) => operation.operationId);
    expect(names.filter((name) => !/^[a-z][A-Za-z]+$/.test(name ?? ""))).toEqual([]);
    expect(new Set(names).size).toBe(names.length);
  });

  it("lists the media routes", () => {
    const { paths } = documented();
    expect(Object.keys(paths).some((path) => path.endsWith("/media"))).toBe(true);
    expect(Object.keys(paths).some((path) => path.endsWith("/media/{media_id}/complete"))).toBe(true);
  });

  it("declares the bearer scheme and puts it on the keyed routes only", () => {
    const document = documented();
    expect(document.components.securitySchemes?.bearer).toMatchObject({ type: "http", scheme: "bearer" });
    expect(document.paths[`${POSTS}/{post_id}/resume`]?.post?.security).toEqual([{ bearer: [] }]);
  });

  it.each([
    ["resume", `${POSTS}/{post_id}/resume`, "post", ["Idempotency-Key"]],
    ["delete", `${POSTS}/{post_id}`, "delete", ["Idempotency-Key", "If-Match"]],
    ["autosave", `${POSTS}/{post_id}`, "patch", ["If-Match"]],
    ["validate", `${POSTS}/validate`, "post", []],
    ["read", `${POSTS}/{post_id}`, "get", []],
  ])("%s documents the header parameters it reads", (_name, path, method, names) => {
    expect(headerNames(documented().paths[path]?.[method]).sort()).toEqual([...names].sort());
  });

  it.each([["DELETE a post", `${POSTS}/{post_id}`, "delete", ["202", "204"]]])(
    "%s documents its extra success answer",
    (_name, path, method, statuses) => {
      expect(Object.keys(documented().paths[path]?.[method]?.responses ?? {})).toEqual(
        expect.arrayContaining(statuses),
      );
    },
  );
});

type Responses = Record<
  string,
  { content?: { "application/json": { schema: { properties: { data: { properties: object } } } } } }
>;
const POSTS = "/api/v1/workspaces/{workspace_id}/posts";
// The public answers that name the state of a post, and the ones that name the operations they started.
describe("the post answers of the public API", () => {
  it.each([
    ["DELETE a post", `${POSTS}/{post_id}`, "delete", "202", ["operation_ids", "state"]],
    ["create a post", POSTS, "post", "201", ["state"]],
    ["schedule a post", `${POSTS}/{post_id}/schedule`, "post", "200", ["state"]],
    ["publish a post", `${POSTS}/{post_id}/publish`, "post", "200", ["state"]],
    ["unschedule a post", `${POSTS}/{post_id}/unschedule`, "post", "200", ["state"]],
    ["read a post", `${POSTS}/{post_id}`, "get", "200", ["state"]],
  ])("%s documents the fields of its answer under its status", (_name, path, method, status, fields) => {
    const document = openApiDocument(documentApp()) as {
      paths: Record<string, Record<string, { responses: Responses }>>;
    };
    const documented = document.paths[path]?.[method]?.responses[status];
    const names = Object.keys(
      documented?.content?.["application/json"].schema.properties.data.properties ?? {},
    );
    expect(names).toEqual(expect.arrayContaining(fields));
  });
});

// What a generated client is typed from. Each row is a place where the document used to say less than the server does.
const at = (path: string, method: string, trail: string): unknown => {
  const operation = (documented().paths[path] as Record<string, unknown> | undefined)?.[method];
  // `application/json` is one key, so its slash does not split.
  return trail
    .split(/(?<!application)\//)
    .reduce<unknown>((node, key) => (node as Record<string, unknown>)?.[key], operation);
};

describe("the types the public API document states", () => {
  const post = "responses/200/content/application/json/schema/properties/data/properties";
  const target = `${post}/targets/items/properties`;
  const draft =
    "requestBody/content/application/json/schema/properties/draft/properties/variants/items/properties";
  const resume = "requestBody/content/application/json/schema/properties";
  const text = { type: "string" };
  const orNull = (type: string) => ({ type: [type, "null"] });
  const READ = [`${POSTS}/{post_id}`, "get"] as const;

  it.each([
    ["evidence kind", `${target}/evidence/items/properties/kind`, text],
    ["evidence permalink", `${target}/evidence/items/properties/permalink`, orNull("string")],
    ["evidence outcome", `${target}/evidence/items/properties/outcome_kind`, orNull("string")],
    ["attempt number", `${target}/attempts/items/properties/attempt_no`, { type: "integer" }],
    ["attempt status", `${target}/attempts/items/properties/http_status`, orNull("integer")],
    ["attempt end", `${target}/attempts/items/properties/finished_at`, orNull("string")],
  ])("a read post states the type of its %s", (_name, trail, type) => {
    expect(at(...READ, trail)).toMatchObject(type);
  });

  it("states what a variant's parts, settings and crop are", () => {
    expect(at(POSTS, "post", `${draft}/parts`)).toMatchObject({
      type: "array",
      items: { type: "object", required: ["kind", "text"] },
    });
    expect(at(POSTS, "post", `${draft}/settings`)).toMatchObject({ type: "object" });
    expect(at(POSTS, "post", `${draft}/media/items/properties/crop`)).toMatchObject(orNull("object"));
  });

  it("names only the channel and the language in the body of a resume", () => {
    expect(Object.keys(at(`${POSTS}/{post_id}/resume`, "post", resume) as object)).toEqual([
      "channel_id",
      "variant_id",
    ]);
  });

  it("states a page size as a whole number from 1 to 100", () => {
    const parameters = at(POSTS, "get", "parameters") as { name: string; schema: unknown }[];
    expect(parameters.find((one) => one.name === "limit")?.schema).toEqual({
      type: "integer",
      minimum: 1,
      maximum: 100,
      default: 20,
    });
  });

  it("states the counts of a listed post as whole numbers", () => {
    const item = "responses/200/content/application/json/schema/properties/data/items/properties";
    expect(at(POSTS, "get", `${item}/target_count`)).toMatchObject({ type: "integer" });
    expect(at(POSTS, "get", `${item}/published_count`)).toMatchObject({ type: "integer" });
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
      error: {
        code: "conflict",
        message: "m",
        next_step: "n",
        fix_url: null,
        requestId: "r",
        details: { field: value },
      },
    });
    expect(parsed.success).toBe(accepted);
    if (parsed.success) expect(parsed.data.error.details).toEqual({ field: value });
  });

  it("states the details of an error as an object with values of five types in the document", () => {
    const document = openApiDocument(documentApp()) as {
      components: { schemas: { Error: { properties: { error: { properties: { details: unknown } } } } } };
    };
    const details = document.components.schemas.Error.properties.error.properties.details as {
      type: string;
      additionalProperties: { anyOf: unknown[] };
    };
    expect(details.type).toBe("object");
    expect(details.additionalProperties.anyOf).toHaveLength(5);
  });

  it("states the next step and the page that fixes a problem on every error", () => {
    const document = openApiDocument(documentApp()) as {
      components: {
        schemas: { Error: { properties: { error: { properties: object; required: string[] } } } };
      };
    };
    const { properties, required } = document.components.schemas.Error.properties.error;
    expect(Object.keys(properties)).toEqual(expect.arrayContaining(["message", "next_step", "fix_url"]));
    expect(required).toEqual(expect.arrayContaining(["message", "next_step", "fix_url"]));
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
    const listed = Object.keys(document.paths);
    expect(listed).toContain("/api/v1/fixture/listed");
    expect(listed).not.toContain("/api/v1/fixture/hidden");
    expect(app.routes.some((route) => route.path === "/api/v1/fixture/hidden")).toBe(true);
  });
});
