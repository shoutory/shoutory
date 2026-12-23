import { readFileSync } from "node:fs";

interface Schema {
  readonly properties?: Record<string, Schema>;
  readonly items?: Schema;
  readonly anyOf?: Schema[];
}
interface Operation {
  readonly requestBody?: { content: { "application/json": { schema: Schema } } };
}

const document = new URL("../../openapi/v1.json", import.meta.url);
const { paths } = JSON.parse(readFileSync(document, "utf8")) as {
  paths: Record<string, Record<string, Operation>>;
};

function straysIn(value: unknown, schema: Schema, at: string): string[] {
  if (schema.anyOf) {
    const [fewest = []] = schema.anyOf
      .map((one) => straysIn(value, one, at))
      .sort((a, b) => a.length - b.length);
    return fewest;
  }
  if (Array.isArray(value)) return value.flatMap((one) => straysIn(one, schema.items ?? {}, at));
  const known = schema.properties;
  if (!known || value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([name, one]) => {
    const field = known[name];
    return field ? straysIn(one, field, `${at}${name}.`) : [`${at}${name}`];
  });
}

/** The fields of a request's body that the API's operation at this address does not name. */
export function strayFields(method: string, url: string, body: unknown): string[] {
  const asked = url.replace(/\{\{.*?\}\}/g, "x").replace(/^[^/]*(\/\/[^/]+)?/, "");
  const found = Object.entries(paths).find(([template]) =>
    new RegExp(`^${template.replace(/\{\w+\}/g, "[^/]+")}$`).test(asked),
  );
  const schema = found?.[1][method.toLowerCase()]?.requestBody?.content["application/json"].schema;
  if (!schema) throw new Error(`the API takes no body on ${method} ${asked}`);
  return straysIn(body, schema, "");
}
