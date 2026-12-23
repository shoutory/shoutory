import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Stand-ins for the hosts that run an integration. Each answers its one request function with a real HTTP call, so a
// redirect is followed unless the integration turns it off, as in the host. No toolkit of a platform is installed.

export const repository = fileURLToPath(new URL("../../../..", import.meta.url));
const load = createRequire(join(repository, "package.json"));

/** A file of an integration as the platform loads it: the built n8n package, the Zapier sources. */
export const integration = <T>(path: string): T => load(join(repository, "integrations", path)) as T;

export type Values = Record<string, unknown>;
type Redirect = "follow" | "manual" | "error";

/** What an integration hands to its host's request function, in either host's spelling. */
export interface Options {
  readonly url?: string;
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: unknown;
  readonly qs?: Values;
  readonly params?: Values;
  readonly timeout?: number;
  readonly size?: number;
  readonly redirect?: Redirect;
  readonly disableFollowRedirect?: boolean;
  readonly ignoreHttpStatusErrors?: boolean;
  readonly returnFullResponse?: boolean;
  readonly skipThrowForStatus?: boolean;
}

export interface Item {
  readonly json: Values;
}

/** The members of the n8n nodes the tests drive. */
export interface N8nAction {
  execute(this: unknown): Promise<Item[][]>;
}
export interface N8nTriggerNode {
  webhook(this: unknown): Promise<{ workflowData?: Item[][] }>;
  readonly webhookMethods: {
    readonly default: Record<"checkExists" | "create" | "delete", (this: unknown) => Promise<boolean>>;
  };
}
export const n8nAction = (): N8nAction => {
  const built = integration<{ Shoutory: new () => N8nAction }>("n8n/dist/nodes/Shoutory/Shoutory.node.js");
  return new built.Shoutory();
};
export const n8nTriggerNode = (): N8nTriggerNode => {
  const built = integration<{ ShoutoryTrigger: new () => N8nTriggerNode }>(
    "n8n/dist/nodes/ShoutoryTrigger/ShoutoryTrigger.node.js",
  );
  return new built.ShoutoryTrigger();
};

/** The members of the Zapier app the tests drive. */
export interface ZapierApp {
  readonly creates: Record<string, { operation: { perform(z: unknown, bundle: Values): Promise<Values> } }>;
  readonly triggers: {
    readonly new_event: {
      readonly operation: {
        performSubscribe(z: unknown, bundle: Values): Promise<Values>;
        performUnsubscribe(z: unknown, bundle: Values): Promise<unknown>;
        perform(z: unknown, bundle: Values): Promise<Values[]>;
      };
    };
  };
}
export const zapierApp = (): ZapierApp => integration<ZapierApp>("zapier/index.js");

async function call(options: Options, redirect: Redirect) {
  const body = options.body;
  const text = body === undefined || typeof body === "string" ? body : JSON.stringify(body);
  const url = new URL(String(options.url));
  for (const [name, value] of Object.entries(options.qs ?? options.params ?? {})) {
    url.searchParams.set(name, String(value));
  }
  const answer = await fetch(url, {
    method: options.method ?? "GET",
    headers: { ...(text === undefined ? {} : { "content-type": "application/json" }), ...options.headers },
    redirect,
    ...(text === undefined ? {} : { body: text }),
  });
  const content = await answer.text();
  let data: unknown;
  try {
    data = JSON.parse(content);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return { status: answer.status, headers: Object.fromEntries(answer.headers), content, data };
}

export interface N8nSetup {
  readonly credentials: Values;
  readonly parameters?: Values;
  readonly staticData?: Values;
  readonly webhookUrl?: string;
  readonly request?: { headers: Values; rawBody?: Buffer; body?: unknown };
}

/** n8n sends no body for an empty object, and with no body no content type. */
function asN8nSends({ body, headers = {}, ...options }: Options): Options {
  const empty = body?.constructor === Object && Object.keys(body as object).length === 0;
  if (body !== undefined && !empty) return { ...options, headers, body };
  const kept = Object.entries(headers).filter(([name]) => name.toLowerCase() !== "content-type");
  return { ...options, headers: Object.fromEntries(kept) };
}

/** The `this` of an n8n node: parameters, credentials, static data, the incoming request and the request helper. */
export function n8nContext(setup: N8nSetup) {
  const requests: Options[] = [];
  const staticData = setup.staticData ?? {};
  // The status a node answered an incoming request with itself, when it did.
  const answered: number[] = [];
  const response = { status: (code: number) => ({ end: () => void answered.push(code) }) };
  const httpRequest = async (options: Options) => {
    requests.push(options);
    const redirect = options.disableFollowRedirect === true ? "manual" : "follow";
    const got = await call(asN8nSends(options), redirect);
    if (got.status >= 300 && options.ignoreHttpStatusErrors !== true) {
      throw new Error(`Request failed with status code ${got.status}`);
    }
    const body = got.data ?? got.content;
    return options.returnFullResponse === true
      ? { statusCode: got.status, headers: got.headers, body }
      : body;
  };
  return {
    requests,
    staticData,
    getInputData: () => [{ json: {} }],
    getNodeParameter: (name: string, _item?: number, fallback?: unknown) =>
      setup.parameters?.[name] ?? fallback ?? "",
    getCredentials: async () => setup.credentials,
    getNode: () => ({ name: "Shoutory", type: "shoutory", typeVersion: 1 }),
    continueOnFail: () => false,
    getWorkflowStaticData: () => staticData,
    getNodeWebhookUrl: () => setup.webhookUrl,
    getHeaderData: () => setup.request?.headers ?? {},
    getBodyData: () => setup.request?.body ?? {},
    getRequestObject: () => ({ ...setup.request }),
    getResponseObject: () => response,
    answered,
    helpers: { httpRequest, returnJsonArray: (rows: unknown) => [rows].flat().map((json) => ({ json })) },
  };
}

class ZapierError extends Error {}

/** zapier-platform-core throws this for a 429 whatever the request asked, and Zapier waits and replays. */
class ThrottledError extends Error {
  override name = "ThrottledError";
}

/** The `z` of a Zapier step. */
export function zapierZ() {
  const requests: Options[] = [];
  const request = async (options: Options) => {
    requests.push(options);
    const got = await call(options, options.redirect ?? "follow");
    if (got.status === 429) throw new ThrottledError("the server asked the step to slow down");
    const throwForStatus = () => {
      if (got.status >= 400) throw new ZapierError(`Got ${got.status} calling the server: ${got.content}`);
    };
    if (options.skipThrowForStatus !== true) throwForStatus();
    const getHeader = (name: string) => got.headers[name.toLowerCase()];
    return { ...got, getHeader, throwForStatus };
  };
  return { requests, request, errors: { Error: ZapierError }, JSON };
}

export interface ActionRun {
  readonly code: number;
  readonly log: string;
  readonly outputs: Record<string, string>;
}

const outputsOf = (text: string): Record<string, string> => {
  const found: Record<string, string> = {};
  for (const match of text.matchAll(/^([\w-]+)<<(\S+)\r?\n([\s\S]*?)\r?\n\2$|^([\w-]+)=(.*)$/gm)) {
    found[(match[1] ?? match[4]) as string] = (match[3] ?? match[5]) as string;
  }
  return found;
};

/** Runs the Action's script as the runner does: inputs in the environment, the event and the outputs in files. */
export async function runAction(
  inputs: Record<string, string>,
  event: unknown,
  extra: Record<string, string> = {},
): Promise<ActionRun> {
  const folder = mkdtempSync(join(tmpdir(), "shoutory-action-"));
  try {
    writeFileSync(join(folder, "event.json"), JSON.stringify(event));
    writeFileSync(join(folder, "output"), "");
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      SystemRoot: process.env.SystemRoot ?? "",
      GITHUB_EVENT_PATH: join(folder, "event.json"),
      GITHUB_OUTPUT: join(folder, "output"),
      GITHUB_REPOSITORY: "example/project",
      ...extra,
    };
    for (const [name, value] of Object.entries(inputs)) env[`INPUT_${name.toUpperCase()}`] = value;
    const child = spawn(process.execPath, [join(repository, "integrations/github-action/main.mjs")], { env });
    let log = "";
    child.stdout.on("data", (chunk) => {
      log += chunk;
    });
    child.stderr.on("data", (chunk) => {
      log += chunk;
    });
    const [code] = await once(child, "close");
    return { code: Number(code), log, outputs: outputsOf(readFileSync(join(folder, "output"), "utf8")) };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

export const release = (change: Record<string, unknown> = {}) => ({
  release: {
    id: 4_100_001,
    name: "Version 2",
    body: "What changed.",
    html_url: "https://github.com/example/project/releases/tag/v2",
    published_at: new Date().toISOString(),
    ...change,
  },
  repository: { full_name: "example/project" },
});
