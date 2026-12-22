import { expect } from "vitest";
import { saveCredential } from "../../src/auth/store.js";
import { COMMANDS, type Deps, runCli } from "../../src/cli.js";
import { fakeTransport, json, type Sent } from "./fakes.js";
import { me, server, terminal } from "./terminal.js";

type Route = (sent: Sent) => Response;

/** The calls to the server that the command does not declare; `me` is every command's to make. */
function undeclared(argv: readonly string[], calls: readonly string[]): string[] {
  const command = COMMANDS.find(({ name }) => name.split(" ").every((word, at) => argv[at] === word));
  const declared = ["GET /api/v1/me", ...(command?.routes ?? [])].map(
    (route) => new RegExp(`^${route.replaceAll(/\{[^}]+\}/g, "[^/]+")}$`),
  );
  return calls.filter((call) => !declared.some((route) => route.test(call)));
}

/** A command that reads prints these words as text and these ids as JSON. */
export async function printsBoth(
  home: string,
  argv: readonly string[],
  routes: Readonly<Record<string, Route>>,
  { expected, ids }: { readonly expected: readonly string[]; readonly ids: readonly string[] },
): Promise<void> {
  const text = await runSignedIn(home, argv, routes);
  expect(text.exit).toBe(0);
  for (const part of expected) expect(text.written.stdout).toContain(part);
  const asJson = await runSignedIn(home, [...argv, "--json"], routes);
  expect(asJson.exit).toBe(0);
  const printed = JSON.stringify(JSON.parse(asJson.written.stdout));
  for (const id of ids) expect(printed).toContain(`"${id}"`);
}

/**
 * Runs one command line for a signed-in person against routes named "METHOD /path". `me` is answered unless a route
 * replaces it; a request no route names fails the run.
 */
export async function runSignedIn(
  home: string,
  argv: readonly string[],
  routes: Readonly<Record<string, Route>>,
  overrides: Partial<Deps> = {},
) {
  const { transport, requests } = fakeTransport((sent) => {
    const name = `${sent.method} ${new URL(sent.url).pathname}`;
    const route = routes[name] ?? (name === "GET /api/v1/me" ? () => json(me) : undefined);
    return route ? route(sent) : json({ error: { code: "not_found", message: `no route ${name}` } }, 404);
  });
  const { deps, written } = terminal(home, { transport, ...overrides });
  await saveCredential(deps, { server, kind: "key", key: "shy_canary1" });
  const exit = await runCli(argv, deps);
  const calls = requests.map((sent) => `${sent.method} ${new URL(sent.url).pathname}`);
  expect(undeclared(argv, calls)).toEqual([]);
  return { exit, requests, calls, written };
}
