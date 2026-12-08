import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import config from "../../vite.config";

const src = resolve(fileURLToPath(import.meta.url), "../../../src");

type Alias = { find: string | RegExp; replacement: string };
const aliases = (config.resolve?.alias ?? []) as Alias[];

// A relative path, or a name the build maps to a file of its own (the aliases of the Vite config). Packages from
// node_modules and the workspace are not part of the page's own modules.
function resolveImport(from: string, spec: string): string | null {
  const aliased = aliases.find(({ find }) => (typeof find === "string" ? find === spec : find.test(spec)));
  if (!spec.startsWith(".") && !aliased) return null;
  const base = aliased
    ? aliased.replacement.replace(/\.(ts|tsx)$/, "")
    : resolve(dirname(from), spec.replace(/\.js$/, ""));
  const found = [`${base}.ts`, `${base}.tsx`, join(base, "index.ts"), base].find(
    (candidate) => existsSync(candidate) && statSync(candidate).isFile(),
  );
  return found ?? null;
}

// The modules a file loads before it runs: static imports and re-exports, never `import type` and never `import()`.
// An import may span lines, so a specifier list is matched up to its `from`.
function staticImports(file: string): string[] {
  const text = readFileSync(file, "utf8");
  const specs = [
    ...text.matchAll(/^\s*(?:import|export)\s+(?!type\b)[^;'"]*?\bfrom\s+["']([^"']+)["']/gm),
    ...text.matchAll(/^\s*import\s+["']([^"']+)["']/gm),
  ].map((found) => found[1] ?? "");
  return specs.flatMap((spec) => resolveImport(file, spec) ?? []);
}

function closure(entries: string[]): Set<string> {
  const seen = new Set<string>(entries);
  const queue = [...entries];
  for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
    for (const next of staticImports(file)) {
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return seen;
}

// A signed-out visitor loads the entry and the sign-in page and nothing of the signed-in app: none of these may be
// reachable from either without an `import()` on the way. How many bytes that costs is the size budget's to say.
const SIGN_IN_MUST_NOT_REACH = [
  "shell/shell.tsx",
  "ui/dialog.tsx",
  "ui/switch.tsx",
  "features/channels/connect-start.tsx",
];

describe("what a signed-out visit loads", () => {
  const reached = [...closure([join(src, "main.tsx"), join(src, "auth/sign-in.tsx")])].map((file) =>
    relative(src, file).replaceAll("\\", "/"),
  );

  it("follows the imports it is meant to follow", () => {
    expect(reached).toEqual(expect.arrayContaining(["main.tsx", "auth/sign-in.tsx", "zod-config.ts"]));
  });

  it.each(SIGN_IN_MUST_NOT_REACH)("does not reach %s", (module) => {
    expect(reached).not.toContain(module);
  });
});
