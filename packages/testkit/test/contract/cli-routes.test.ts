import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { COMMANDS } from "../../../cli/src/cli.js";

// These sign in, sign out or write a local settings file, so no one route is what they do.
const WITHOUT_ROUTE = ["login", "logout", "mcp connect"];

const openapi = JSON.parse(
  readFileSync(new URL("../../../../apps/api/openapi/v1.json", import.meta.url), "utf8"),
) as { paths: Record<string, Record<string, unknown>> };

const documented = new Set(
  Object.entries(openapi.paths).flatMap(([path, operations]) =>
    Object.keys(operations).map((method) => `${method.toUpperCase()} ${path}`),
  ),
);

it("the commands without a route are exactly the named ones", () => {
  const without = COMMANDS.filter((command) => command.routes.length === 0).map((command) => command.name);
  expect(without.sort()).toEqual([...WITHOUT_ROUTE].sort());
});

it.each(COMMANDS.map((command) => [command.name, command.routes] as const))(
  "every route of %s is in the OpenAPI document",
  (_name, routes) => {
    expect(routes.filter((route) => !documented.has(route))).toEqual([]);
  },
);
