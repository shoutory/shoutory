import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { expect } from "vitest";
import { upsertCliClient } from "../../src/auth/oauth-provider/cli-client.js";
import { createFsDriver } from "../../src/storage/fs-driver.js";
import { act } from "./device-world.js";
import { startWorld, type User, type World } from "./public-posts-world.js";

// The command line as a person runs it: the built program in a child process, with its own home and config folders,
// against the app served on a loopback port. Everything a run prints and every secret the server hands out is kept,
// for the canary.

const root = fileURLToPath(new URL("../../../..", import.meta.url));
const noBrowser = new URL("./cli-no-browser.mjs", import.meta.url).href;

/** Compiles the command line, so that the run is of the source as it is now. */
export function buildCli(): void {
  const tsc = join(root, "node_modules/typescript/bin/tsc");
  execFileSync(process.execPath, [tsc, "-b", "packages/cli"], { cwd: root });
}

export interface CliWorld {
  readonly w: World;
  readonly origin: string;
  readonly storage: ReturnType<typeof createFsDriver>;
  /** Tokens, keys and device codes, each with the field it was handed out in. */
  readonly secrets: Map<string, string>;
  /** Upload addresses. On the filesystem store they are routes of this server, which its log names like any other. */
  readonly addresses: Set<string>;
  /** All that any run printed. */
  readonly printed: string[];
  /** What to do with an upload before its completion is answered, as the worker would. */
  processUpload: ((workspace: string, id: string) => Promise<void>) | undefined;
  close(): Promise<void>;
}

const SECRET_FIELDS = ["device_code", "access_token", "refresh_token"];

function collect(value: unknown, cli: CliWorld): void {
  if (typeof value !== "object" || value === null) return;
  for (const [name, inner] of Object.entries(value)) {
    if (typeof inner !== "string") collect(inner, cli);
    else if (SECRET_FIELDS.includes(name)) cli.secrets.set(inner, name);
    else if (name === "url") cli.addresses.add(inner);
  }
}

const HANDS_OUT = /\/(device\/code|oauth2\/token|media|media\/[^/]+\/parts)$/;
const COMPLETES = /\/workspaces\/([^/]+)\/media\/([^/]+)\/complete$/;

async function observe(cli: CliWorld, request: Request, answer: Response): Promise<void> {
  const { pathname } = new URL(request.url);
  if (request.method !== "POST" || !answer.ok) return;
  if (HANDS_OUT.test(pathname)) collect(await answer.clone().json(), cli);
  const done = COMPLETES.exec(pathname);
  if (done) await cli.processUpload?.(done[1] as string, done[2] as string);
}

type Fetch = Parameters<typeof serve>[0]["fetch"];

async function listen(fetch: Fetch): Promise<{ server: Server; origin: string }> {
  return new Promise((resolve) => {
    const server = serve({ fetch, port: 0, hostname: "127.0.0.1" }, (info: AddressInfo) =>
      resolve({ server: server as Server, origin: `http://127.0.0.1:${info.port}` }),
    );
  });
}

export async function startCliWorld(): Promise<CliWorld> {
  const dir = await mkdtemp(join(tmpdir(), "shoutory-cli-storage-"));
  let handler: Fetch = () => new Response(null, { status: 503 });
  const { server, origin } = await listen((request, env) => handler(request, env));
  const storage = createFsDriver(dir);
  const w = await startWorld({ publicOrigin: origin, storage });
  await upsertCliClient(w.fx.db.pool("auth"), origin);
  const cli: CliWorld = {
    w,
    origin,
    storage,
    secrets: new Map(),
    addresses: new Set(),
    printed: [],
    processUpload: undefined,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await w.fx.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
  handler = async (request, env) => {
    const answer = await w.fx.app.fetch(request, env);
    await observe(cli, request, answer);
    return answer;
  };
  return cli;
}

export interface Ran {
  readonly exit: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface Machine {
  readonly home: string;
  readonly credentials: string;
  run(argv: readonly string[], o?: { stdin?: string; seen?: (stdout: string) => void }): Promise<Ran>;
}

// Every folder the command line reads is inside the run's own home; only what Windows itself needs comes from outside.
function environment(home: string): NodeJS.ProcessEnv {
  const { SystemRoot, TEMP, TMP } = process.env;
  return {
    ...(SystemRoot ? { SystemRoot } : {}),
    ...(TEMP ? { TEMP } : {}),
    ...(TMP ? { TMP } : {}),
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "appdata"),
    XDG_CONFIG_HOME: join(home, "config"),
    CLAUDE_CONFIG_DIR: join(home, "claude"),
    CODEX_HOME: join(home, "codex"),
    GEMINI_CLI_HOME: home,
  };
}

function runIn(cli: CliWorld, home: string): Machine["run"] {
  const main = join(root, "packages/cli/dist/main.js");
  return (argv, o = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--import", noBrowser, main, ...argv], {
        cwd: home,
        env: environment(home),
      });
      const out = { stdout: "", stderr: "" };
      child.stdout.on("data", (chunk) => {
        out.stdout += chunk;
        o.seen?.(out.stdout);
      });
      child.stderr.on("data", (chunk) => {
        out.stderr += chunk;
      });
      child.once("error", reject);
      child.once("close", (code) => {
        cli.printed.push(out.stdout, out.stderr);
        resolve({ exit: code ?? -1, ...out });
      });
      child.stdin.end(o.stdin ?? "");
    });
}

const homes: string[] = [];

export async function machine(cli: CliWorld): Promise<Machine> {
  const home = await mkdtemp(join(tmpdir(), "shoutory-cli-home-"));
  homes.push(home);
  const config = join(home, process.platform === "win32" ? "appdata" : "config");
  return { home, credentials: join(config, "shoutory", "credentials.json"), run: runIn(cli, home) };
}

export const removeMachines = () =>
  Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));

/** The person types the code at the approval page. */
async function approve(cli: CliWorld, who: User, userCode: string): Promise<void> {
  const headers = { origin: cli.origin };
  const looked = await act(cli.w, "lookup", who, { user_code: userCode }, { headers });
  expect(looked.status, "the lookup").toBe(200);
  const body = { user_code: userCode, workspace_ids: [cli.w.ws] };
  const approved = await act(cli.w, "approve", who, body, { headers });
  expect([approved.status, approved.body.error], "the approval").toEqual([200, undefined]);
}

/** `login` on a machine, approved by `who` while the command waits. */
export async function login(cli: CliWorld, on: Machine, who: User, flags: string[] = []): Promise<Ran> {
  let approval: Promise<void> | undefined;
  const ran = await on.run(["login", "--server", cli.origin, ...flags], {
    seen: (stdout) => {
      const code = /Your code: (\S+)/.exec(stdout)?.[1];
      if (code !== undefined && approval === undefined) approval = approve(cli, who, code);
      approval?.catch(() => undefined);
    },
  });
  await approval;
  expect([ran.exit, ran.stderr], "login").toEqual([0, ""]);
  return ran;
}

/** The stored sign-in of a test's own machine, to put back or to age. */
export async function stored(on: Machine): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(on.credentials, "utf8")) as Record<string, unknown>;
}

export const store = (on: Machine, credential: Record<string, unknown>) =>
  writeFile(on.credentials, JSON.stringify(credential));

/** No secret the server handed out, and no part of an upload address's query, was printed or logged. */
export function expectNoSecrets(cli: CliWorld): void {
  const printed = cli.printed.join("\n");
  const logged = cli.w.fx.logged.join("\n");
  // A collector that misses a kind would leave nothing of that kind to look for.
  expect([...cli.secrets.values()]).toEqual(expect.arrayContaining(SECRET_FIELDS));
  const leaked = [...cli.secrets.keys()].filter(
    (secret) => printed.includes(secret) || logged.includes(secret),
  );
  expect(leaked).toEqual([]);
  expect([...cli.addresses].filter((address) => printed.includes(address))).toEqual([]);
  expect(printed).not.toMatch(/shy_[A-Za-z0-9]/);
}
