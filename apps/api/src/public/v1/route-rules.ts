import { settingsSchema } from "@shoutory/core/content";
import type { z } from "zod";

// One row per policy: whether a route of that policy may be part of the public API; a policy missing from the table is
// refused.
const PUBLIC_POLICIES: Readonly<Record<string, boolean>> = {
  session: true,
  bearer: true,
  either: true,
  public: true,
  step_up: false,
  portal: false,
};

export interface PublicSpecView {
  readonly method: string;
  readonly path: string;
  readonly policy: string;
  readonly cookieOnly?: boolean | undefined;
  readonly csrf?: string | undefined;
  readonly rawBody?: unknown;
  readonly output?: z.ZodType | undefined;
  readonly idempotent?: "store" | "no_answer" | undefined;
  readonly effect?: false | undefined;
}

// What a public route may not combine with, and why: each option exists for a cookie or a mail link, which a key or
// token client cannot use.
// The only routes that take a raw body from a key: the original of an upload and a part of a filesystem upload.
export const RAW_BODY_PATHS: ReadonlySet<string> = new Set([
  "/api/v1/workspaces/{workspace_id}/media/{media_id}/original",
  "/api/v1/workspaces/{workspace_id}/media/{media_id}/parts/{number}",
]);

function pairProblem(spec: PublicSpecView): string | undefined {
  if (PUBLIC_POLICIES[spec.policy] !== true) return `publicApi is not for the ${spec.policy} policy`;
  if (spec.cookieOnly) return "publicApi cannot be cookieOnly";
  if (spec.csrf !== undefined) return "publicApi cannot use the token CSRF opt-out";
  if (spec.rawBody && !(spec.method === "put" && RAW_BODY_PATHS.has(spec.path)))
    return "publicApi cannot take a raw body";
  return undefined;
}

interface Def {
  readonly type: string;
  readonly shape?: Readonly<Record<string, z.core.$ZodType>>;
  readonly catchall?: unknown;
  readonly element?: z.core.$ZodType;
  readonly innerType?: z.core.$ZodType;
  readonly options?: readonly z.core.$ZodType[];
  readonly items?: readonly z.core.$ZodType[];
  readonly rest?: z.core.$ZodType | null;
}

const WRAPPERS: ReadonlySet<string> = new Set(["optional", "nullable", "default", "readonly", "nonoptional"]);
const LEAVES: ReadonlySet<string> = new Set([
  "string",
  "number",
  "boolean",
  "enum",
  "literal",
  "null",
  "date",
]);

// The one free-form leaf is the bounded settings object, and only that schema itself: a record written inline is refused.
const isLeaf = (schema: z.core.$ZodType, def: Def): boolean =>
  LEAVES.has(def.type) || schema === settingsSchema;

// An output is an allowlist: a plain object strips what the handler left in, so every object reached is a plain
// `z.object`. A strict object would fail on an extra column instead of dropping it, and a loose object, a catchall, an
// any, an unknown or an open record would pass it through.
function shapeProblem(schema: z.core.$ZodType, at: string): string | undefined {
  const def = schema._zod.def as Def;
  if (def.type === "object") {
    if (def.catchall !== undefined) return `${at} is not a plain object (no strict, loose or catchall)`;
    return firstProblem(Object.entries(def.shape ?? {}).map(([key, child]) => [`${at}.${key}`, child]));
  }
  if (def.type === "array" && def.element) return shapeProblem(def.element, `${at}[]`);
  if (WRAPPERS.has(def.type) && def.innerType) return shapeProblem(def.innerType, at);
  if (def.type === "union" && def.options) {
    return firstProblem(def.options.map((child) => [at, child]));
  }
  if (def.type === "tuple" && def.items) {
    const children = def.rest ? [...def.items, def.rest] : def.items;
    return firstProblem(children.map((child) => [at, child]));
  }
  return isLeaf(schema, def) ? undefined : `${at} is a ${def.type}, which lets unlisted data through`;
}

function firstProblem(children: readonly (readonly [string, z.core.$ZodType])[]): string | undefined {
  for (const [at, child] of children) {
    const found = shapeProblem(child, at);
    if (found) return found;
  }
  return undefined;
}

export function assertPublicApi(spec: PublicSpecView): void {
  const where = `defineRoute: ${spec.method} ${spec.path}`;
  const pair = pairProblem(spec);
  if (pair) throw new Error(`${where}: ${pair}`);
  if (!spec.output) throw new Error(`${where}: a publicApi route needs an output schema`);
  if ((spec.output._zod.def as Def).type !== "object") {
    throw new Error(`${where}: the output of a publicApi route is a z.object`);
  }
  const problem = shapeProblem(spec.output, "output");
  if (problem) throw new Error(`${where}: the output schema is refused: ${problem}`);
  const writes = spec.method === "post" || spec.method === "delete";
  if (writes && spec.effect !== false && spec.idempotent === undefined) {
    throw new Error(
      `${where}: a publicApi POST or DELETE declares idempotent, or effect: false when it changes nothing`,
    );
  }
}
