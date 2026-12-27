import { z } from "zod";
import type { RegisteredRoute } from "../../src/http/define-route.js";

// Builds a call for a route from what the route itself declares, so a probe reaches the check behind the validators.
// A route whose schema this cannot satisfy answers 400 to its probe and fails, until it is described in `GIVEN`.
const UUID = "0190a000-0000-7000-8000-00000000beef";

interface Schema {
  readonly type?: string | readonly string[];
  readonly const?: unknown;
  readonly enum?: readonly unknown[];
  readonly format?: string;
  readonly pattern?: string;
  readonly minLength?: number;
  readonly minimum?: number;
  readonly exclusiveMinimum?: number;
  readonly minItems?: number;
  readonly items?: Schema;
  readonly properties?: Readonly<Record<string, Schema>>;
  readonly required?: readonly string[];
  readonly anyOf?: readonly Schema[];
  readonly oneOf?: readonly Schema[];
  readonly allOf?: readonly Schema[];
}

const FORMATS: Readonly<Record<string, string>> = {
  uuid: UUID,
  guid: UUID,
  email: "probe@example.test",
  "date-time": "2099-01-01T10:00:00Z",
  date: "2099-01-01",
  time: "10:00:00",
  uri: "https://probe.example.test/x",
};

function text(schema: Schema): string {
  const known = schema.format === undefined ? undefined : FORMATS[schema.format];
  if (known !== undefined) return known;
  const candidates = ["a", "1", UUID, "10:00", "2099-01-01T10:00:00", "UTC", "probe.example.test", "en"];
  const long = "a".repeat(schema.minLength ?? 1);
  const pattern = schema.pattern === undefined ? undefined : new RegExp(schema.pattern, "u");
  return (
    [long, ...candidates].find(
      (one) => one.length >= (schema.minLength ?? 0) && (pattern?.test(one) ?? true),
    ) ?? long
  );
}

/** The schema a value is built from, past a choice or a combination. */
function branch(schema: Schema): Schema | undefined {
  const either = schema.anyOf ?? schema.oneOf;
  if (either) return either.find((one) => one.type !== "null") ?? {};
  return schema.allOf?.[0];
}

export function sample(schema: Schema): unknown {
  if (schema.const !== undefined) return schema.const;
  if (schema.enum !== undefined) return schema.enum[0];
  const chosen = branch(schema);
  if (chosen) return sample(chosen);
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (type === "object") {
    const wanted = schema.required ?? [];
    return Object.fromEntries(wanted.map((key) => [key, sample(schema.properties?.[key] ?? {})]));
  }
  if (type === "array") return Array.from({ length: schema.minItems ?? 0 }, () => sample(schema.items ?? {}));
  if (type === "integer" || type === "number") {
    return schema.minimum ?? (schema.exclusiveMinimum === undefined ? 1 : schema.exclusiveMinimum + 1);
  }
  if (type === "boolean") return false;
  return type === "null" ? null : text(schema);
}

const jsonOf = (schema: unknown): Schema =>
  z.toJSONSchema(schema as z.ZodType, { io: "input", unrepresentable: "any" }) as Schema;

export interface Declared {
  readonly body?: unknown;
  readonly params?: unknown;
  readonly query?: unknown;
}

/** What a route asks that its schema alone cannot show: a rule across fields, a raw body, a name of a closed set. */
export interface Given {
  readonly ids?: Readonly<Record<string, string>>;
  readonly query?: string;
  readonly body?: unknown;
  /** A body sent as written, under this content type. */
  readonly raw?: string;
}

const WS = "/api/v1/workspaces/{workspace_id}";
const DIGEST = "0".repeat(64);
const DAYS = { from: "2026-01-01", to: "2026-01-02" };
const RANGE = "from=2099-01-01T00:00:00Z&to=2099-01-08T00:00:00Z";
const QUEUE = { name: "probe", tz: "UTC", slots: [], channel_ids: [] };
const RULE = {
  name: "probe",
  rule: "FREQ=DAILY",
  local_time: "10:00",
  tz: "UTC",
  starts_on: "2099-01-01",
  template_post_id: UUID,
};
const BYTES = { raw: "application/octet-stream" };

export const GIVEN: Readonly<Record<string, Given>> = {
  "GET /api/v1/organizations/{organization_id}/all-clients/calendar": { query: RANGE },
  [`GET ${WS}/calendar`]: { query: RANGE },
  [`GET ${WS}/audit-verify`]: { query: new URLSearchParams(DAYS).toString() },
  [`GET ${WS}/data-exports/{export_id}/files/{name}`]: { ids: { name: "posts.json" } },
  [`PATCH ${WS}`]: { body: { name: "probe" } },
  [`POST ${WS}/queues`]: { body: QUEUE },
  [`PUT ${WS}/queues/{queue_id}`]: { body: { ...QUEUE, version: 1 } },
  [`POST ${WS}/recurrence-rules`]: { body: RULE },
  [`PUT ${WS}/recurrence-rules/{rule_id}`]: { body: { ...RULE, version: 1 } },
  [`PUT ${WS}/imports`]: { query: "file_name=probe.csv", raw: "text/csv" },
  [`PATCH ${WS}/rss-feeds/{feed_id}`]: { body: { expected_version: 1, active: true } },
  [`PATCH ${WS}/comments/{comment_id}`]: { body: { body: "probe" } },
  [`PATCH ${WS}/utm-presets/{preset_id}`]: { body: { name: "probe" } },
  [`PUT ${WS}/link-shortener`]: { body: { endpoint: "https://sho.example.test/x", key: "probe-key-1" } },
  [`PATCH ${WS}/webhook-endpoints/{id}`]: { body: { url: "https://probe.example.test/hook" } },
  [`PUT ${WS}/branding`]: { body: { colours: null, logo_media_id: null } },
  [`POST ${WS}/audit-exports`]: { body: DAYS },
  [`POST ${WS}/media`]: { body: { file_name: "a.png", mime: "image/png", byte_size: 1, sha256: DIGEST } },
  [`POST ${WS}/media/{media_id}/parts`]: { body: { parts: [{ number: 1, sha256: DIGEST }] } },
  [`PUT ${WS}/media/{media_id}/original`]: BYTES,
  [`PUT ${WS}/media/{media_id}/parts/{number}`]: { ...BYTES, ids: { number: "1" } },
  [`PATCH ${WS}/media/{media_id}`]: { body: { in_library: true } },
  [`POST ${WS}/connect/{provider_id}/secret`]: {
    ids: { provider_id: "fixture_secret" },
    body: { secret: "probe-secret-value-1" },
  },
};

interface RouteConfig {
  readonly method: string;
  readonly path: string;
  readonly request?: {
    readonly body?: { readonly content?: Readonly<Record<string, { readonly schema: unknown }>> };
    readonly params?: unknown;
    readonly query?: unknown;
  };
}

/** Keeps the input schemas a route was made with, by "METHOD documented-path"; the hidden routes have no other record. */
export function keepInputs(into: Map<string, Declared>, config: RouteConfig): void {
  into.set(`${config.method.toUpperCase()} ${config.path}`, {
    body: config.request?.body?.content?.["application/json"]?.schema,
    params: config.request?.params,
    query: config.request?.query,
  });
}

export interface Probe {
  readonly method: string;
  readonly path: string;
  readonly body?: string;
  readonly type?: string;
}

const sampled = (schema: unknown) => (schema ? (sample(jsonOf(schema)) as Record<string, unknown>) : {});

function bodyOf(route: RegisteredRoute, declared: Declared | undefined, given: Given) {
  if (route.method === "GET") return {};
  if (given.raw !== undefined) return { type: given.raw, body: "probe" };
  const body = given.body ?? (declared?.body ? sample(jsonOf(declared.body)) : undefined);
  return body === undefined ? {} : { type: "application/json", body: JSON.stringify(body) };
}

/** One call of a route: its ids replaced by the ones named, every other input by its description or a sample. */
export function probeOf(
  route: RegisteredRoute,
  declared: Declared | undefined,
  ids: Readonly<Record<string, string>>,
): Probe {
  const given = GIVEN[`${route.method} ${route.documentPath}`] ?? {};
  const params = sampled(declared?.params);
  const named: Readonly<Record<string, string>> = { ...given.ids, ...ids };
  const path = route.documentPath.replace(/\{(\w+)\}/g, (_all, name: string) =>
    encodeURIComponent(named[name] ?? String(params[name] ?? UUID)),
  );
  const query = sampled(declared?.query) as Record<string, string>;
  const search = given.query ?? new URLSearchParams(query).toString();
  return {
    method: route.method,
    path: search === "" ? path : `${path}?${search}`,
    ...bodyOf(route, declared, given),
  };
}
