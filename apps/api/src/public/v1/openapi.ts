import { z } from "zod";
import { type App, registeredRoutes } from "../../routes/define-route.js";
import { errorEnvelope } from "./envelope.js";
import { OPERATION_NAMES } from "./operation-names.js";
import { RAW_BODY_PATHS } from "./route-rules.js";

type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

interface Document {
  components?: { schemas?: Record<string, Json> };
  [key: string]: unknown;
}

/** The error answer, a named schema of its own so the document states the closed list of codes even with no route. */
function errorSchema(): Json {
  const { $schema: _dialect, ...schema } = z.toJSONSchema(errorEnvelope, { target: "draft-2020-12" });
  return schema as Json;
}

interface Operation {
  operationId?: string | undefined;
  parameters?: Json[];
  requestBody?: Json;
  security?: Json[];
}

// A file goes up as its bytes, which no schema of the route states.
const BYTES: Json = {
  required: true,
  content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } },
};

// What the route types know and the generated schema does not: the operation's name, how a caller proves itself, the
// headers a route reads and a body of bytes.
function describeCalls(app: App, document: Document & { paths?: Record<string, Record<string, Operation>> }) {
  for (const route of registeredRoutes(app)) {
    const operation = route.publicApi
      ? document.paths?.[route.documentPath]?.[route.method.toLowerCase()]
      : undefined;
    if (!operation) continue;
    operation.operationId = OPERATION_NAMES.get(`${route.method.toLowerCase()} ${route.documentPath}`);
    if (route.method.toLowerCase() === "put" && RAW_BODY_PATHS.has(route.documentPath))
      operation.requestBody = BYTES;
    const headers = route.headers.map((name) => ({
      name,
      in: "header",
      required: !(name === "If-Match" && route.optionalIfMatch),
      schema: { type: "string" },
    }));
    operation.parameters = [...(operation.parameters ?? []), ...headers];
    if (route.policy === "bearer" || route.policy === "either") operation.security = [{ bearer: [] }];
  }
}

const isRefused = (value: Json): boolean =>
  typeof value === "object" && value !== null && "x-refused" in value;

/** The value without any field a route names only to refuse it. */
function withoutRefused(value: Json): Json {
  if (Array.isArray(value)) return value.map(withoutRefused);
  if (typeof value !== "object" || value === null) return value;
  const kept = Object.entries(value).filter(([, inner]) => !isRefused(inner as Json));
  return Object.fromEntries(kept.map(([key, inner]) => [key, withoutRefused(inner as Json)]));
}

/** The document of every route flagged publicApi; a route that is not flagged is hidden and never appears. */
export function openApiDocument(app: App): Json {
  const document = JSON.parse(
    JSON.stringify(
      app.getOpenAPI31Document({ openapi: "3.1.0", info: { title: "Shoutory API", version: "1.0.0" } }),
    ),
  ) as Document;
  describeCalls(app, document);
  document.paths = withoutRefused(document.paths as Json);
  const schemas = { ...document.components?.schemas, Error: errorSchema() };
  const securitySchemes = { bearer: { type: "http", scheme: "bearer" } };
  return { ...document, components: { ...document.components, schemas, securitySchemes } } as Json;
}

function sorted(value: Json): Json {
  if (Array.isArray(value)) return value.map(sorted);
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as { readonly [key: string]: Json }).sort(([a], [b]) =>
      a < b ? -1 : Number(a > b),
    );
    return Object.fromEntries(entries.map(([key, inner]) => [key, sorted(inner)]));
  }
  return value;
}

const WIDTH = 110;
const isScalar = (value: Json): boolean => value === null || typeof value !== "object";

// The layout the repository's formatter keeps: two spaces, a list of plain values on one line when it fits.
function render(value: Json, indent: string, taken: number): string {
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const inline = `[${value.map((item) => JSON.stringify(item)).join(", ")}]`;
    if (value.every(isScalar) && indent.length + taken + inline.length < WIDTH) return inline;
    const inner = `${indent}  `;
    return `[\n${value.map((item) => `${inner}${render(item, inner, 0)}`).join(",\n")}\n${indent}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as { readonly [key: string]: Json });
    if (entries.length === 0) return "{}";
    const inner = `${indent}  `;
    const lines = entries.map(([key, item]) => {
      const head = `${JSON.stringify(key)}: `;
      return `${inner}${head}${render(item, inner, head.length)}`;
    });
    return `{\n${lines.join(",\n")}\n${indent}}`;
  }
  return JSON.stringify(value);
}

/** The checked-in form: keys in order at every depth, so a diff shows a change and never a reshuffle. */
export const documentText = (document: Json): string => `${render(sorted(document), "", 0)}\n`;
