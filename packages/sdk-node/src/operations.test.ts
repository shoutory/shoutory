import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { call, clientFor, type Recorder, recorder, type Seen } from "../test/support/client.js";

interface Schema {
  type?: string | string[];
  enum?: unknown[];
  const?: unknown;
  format?: string;
  properties?: Record<string, Schema>;
  additionalProperties?: Schema | boolean;
  items?: Schema;
  anyOf?: Schema[];
  oneOf?: Schema[];
  minimum?: number;
}

interface Parameter {
  in: "path" | "query" | "header";
  name: string;
  schema: Schema;
}

interface Operation {
  operationId?: string;
  parameters?: Parameter[];
  requestBody?: { content: Record<string, { schema: Schema }> };
  responses: Record<string, unknown>;
}

const DOCUMENT = new URL("../../../apps/api/openapi/v1.json", import.meta.url);
const { paths } = JSON.parse(readFileSync(DOCUMENT, "utf8")) as {
  paths: Record<string, Record<string, Operation>>;
};
const operations = Object.entries(paths).flatMap(([path, item]) =>
  Object.entries(item).map(([method, operation]) => ({ path, method: method.toUpperCase(), operation })),
);
const BINARY = /\/(original|parts\/\{number\})$/;
const callable = operations.filter(({ path, method }) => !(method === "PUT" && BINARY.test(path)));

const NAMES =
  `getMe getAgentBudget decideApprovalRequest listChannels getChannel updateChannel createMedia getMedia
  completeMedia uploadMediaOriginal listMediaParts createMediaPartUrls uploadMediaPart importMedia listPosts createPost
  validatePost getPost updatePost deletePost publishPost editPublishedPost schedulePost unschedulePost queuePost resumeThread listRequests
  listWebhookEndpoints createWebhookEndpoint getWebhookEndpoint updateWebhookEndpoint deleteWebhookEndpoint
  listWebhookDeliveries redeliverWebhook rotateWebhookSecret testWebhookEndpoint listWebhookEventTypes
  readLinkCard bulkDeletePosts bulkLabelPosts bulkReschedulePosts arrangeQueue`.split(/\s+/);

function scalar(type: string | undefined, schema: Schema, label: string): unknown {
  if (type === "integer" || type === "number") return Math.max(schema.minimum ?? 0, label.length + 1);
  if (type === "boolean") return true;
  if (schema.format === "date-time") return "2027-01-02T03:04:05Z";
  return `v-${label}`;
}

/** A value of the schema with every property filled, each string named after its place. */
function sample(schema: Schema, label: string): unknown {
  if (schema.const !== undefined) return schema.const;
  if (schema.enum) return schema.enum.find((value) => value !== null);
  const choice = (schema.anyOf ?? schema.oneOf)?.find((one) => one.type !== "null");
  if (choice) return sample(choice, label);
  const type = [schema.type].flat().find((one) => one !== "null");
  if (type === "array") return [sample(schema.items ?? {}, `${label}-0`)];
  if (type !== "object" && !schema.properties) return scalar(type, schema, label);
  const entries = Object.entries(schema.properties ?? {});
  if (entries.length === 0) return { extra: `v-${label}` };
  return Object.fromEntries(entries.map(([name, one]) => [name, sample(one, `${label}-${name}`)]));
}

function requestOf(path: string, operation: Operation) {
  const input: Record<string, unknown> = {};
  const query = new URLSearchParams();
  let url = path;
  let ifMatch: string | undefined;
  let keyed = false;
  for (const { in: place, name, schema } of operation.parameters ?? []) {
    if (name === "Idempotency-Key") keyed = true;
    else if (name === "If-Match") ifMatch = "7";
    else input[name] = sample(schema, name);
    if (place === "path") url = url.replace(`{${name}}`, String(input[name]));
    if (place === "query") query.set(name, String(input[name]));
  }
  // A webhook endpoint's version is answered as a number, a post's as text.
  if (ifMatch !== undefined) input.if_match = path.includes("/webhook-endpoints") ? Number(ifMatch) : ifMatch;
  const schema = operation.requestBody?.content["application/json"]?.schema;
  if (schema) input.body = sample(schema, "body");
  return { input, url, query, ifMatch, keyed, body: input.body };
}

const open: Recorder[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((server) => server.close()));
});

function expectSent(seen: Seen | undefined, method: string, sent: ReturnType<typeof requestOf>): void {
  const url = new URL(seen?.url ?? "", "http://localhost");
  expect({ method: seen?.method, path: url.pathname }).toEqual({ method, path: sent.url });
  expect([...url.searchParams].sort()).toEqual([...sent.query].sort());
  expect(seen?.headers["if-match"]).toBe(sent.ifMatch === undefined ? undefined : `"${sent.ifMatch}"`);
  expect(seen?.headers["idempotency-key"]).toBe(sent.keyed ? "key-1" : undefined);
  expect(seen?.headers["user-agent"]).toMatch(/^shoutory-node\/\d/);
  const text = seen?.body.toString() ?? "";
  expect(text === "" ? undefined : JSON.parse(text)).toEqual(sent.body);
}

describe("every operation of the document", () => {
  it("has a name from the published list", () => {
    expect(operations.map(({ operation }) => operation.operationId).sort()).toEqual([...NAMES].sort());
  });

  it.each(callable)("$method $path sends what was given and answers each 2xx", async (row) => {
    const { operationId } = row.operation;
    expect(operationId).toBeDefined();
    const codes = Object.keys(row.operation.responses).filter((code) => code.startsWith("2"));
    expect(codes.length).toBeGreaterThan(0);
    for (const code of codes) {
      const status = Number(code);
      const answer = { data: { marker: code }, meta: { next_cursor: null } };
      const server = await recorder({ status, ...(status === 204 ? {} : { body: answer }) });
      open.push(server);
      const sent = requestOf(row.path, row.operation);
      const client = await clientFor(server.url);
      const options = sent.keyed ? { idempotencyKey: "key-1" } : {};
      const got = await call(client, operationId ?? "", sent.input, options);
      expect(got).toEqual(status === 204 ? undefined : answer);
      expectSent(server.seen[0], row.method, sent);
    }
  });
});
