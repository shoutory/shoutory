import { z } from "zod";
import type { App } from "../../routes/define-route.js";
import { errorEnvelope } from "./envelope.js";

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

/** The document of every route flagged publicApi; a route that is not flagged is hidden and never appears. */
export function openApiDocument(app: App): Json {
  const document = JSON.parse(
    JSON.stringify(
      app.getOpenAPI31Document({ openapi: "3.1.0", info: { title: "Shoutory API", version: "1.0.0" } }),
    ),
  ) as Document;
  const schemas = { ...document.components?.schemas, Error: errorSchema() };
  return { ...document, components: { ...document.components, schemas } } as Json;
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
