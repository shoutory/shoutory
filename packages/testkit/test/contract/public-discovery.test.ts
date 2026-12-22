import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// What is published for anyone to read, the public documents, the client setup text and the plugin, holds no key,
// token, secret or workspace id.
const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

// A documentation id is written with this prefix, so a real one stands out.
const EXAMPLE_ID = "0190a000-0000-7000-8000-";
const SECRET_SHAPES: [string, RegExp][] = [
  ["an API key", /shy_[A-Z2-7]{16}_[A-Za-z0-9_-]{49}/],
  ["an OAuth token", /shy[or]_[A-Za-z0-9_-]{49}/],
  ["a webhook secret", /whsec_[A-Za-z0-9+/=_-]{16,}/],
  ["a signed token", /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\./],
  ["a bearer value", /Bearer [A-Za-z0-9._-]{20,}/],
  ["a workspace or other real id", new RegExp(`(?!${EXAMPLE_ID})\\b[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-`)],
];
const found = (text: string): string[] =>
  SECRET_SHAPES.filter(([, shape]) => shape.test(text)).map(([name]) => name);

const filesUnder = (folder: string): string[] =>
  existsSync(folder)
    ? readdirSync(folder, { recursive: true, encoding: "utf8" })
        .filter((file) => statSync(join(folder, file)).isFile())
        .map((file) => file.replaceAll("\\", "/"))
    : [];

const PUBLISHED: [string, string[]][] = [
  ["docs/developers", ["llms.txt", "server.json"]],
  [
    "integrations/claude-plugin",
    [
      ".claude-plugin/plugin.json",
      ".mcp.json",
      "LICENSE",
      "README.md",
      "skills/check/SKILL.md",
      "skills/connect/SKILL.md",
      "skills/schedule/SKILL.md",
    ],
  ],
  // The client setup text lives with the developer screens.
  ["apps/web/src/features/developers", ["connected-apps/client-snippets.ts"]],
];

describe("what is published", () => {
  it.each(PUBLISHED)("%s holds its files and none of them holds a secret or an id", (folder, needed) => {
    const root = join(ROOT, folder);
    // Test files plant fake secrets on purpose and are not published.
    const files = filesUnder(root).filter((file) => !/\.test\.tsx?$/.test(file));
    expect(files).toEqual(expect.arrayContaining(needed));
    const leaked = files.flatMap((file) =>
      found(readFileSync(join(root, file), "utf8")).map((what) => `${file}: ${what}`),
    );
    expect(leaked).toEqual([]);
  });

  it.each([
    ["an API key", `shy_${"A".repeat(16)}_${"a".repeat(49)}`],
    ["an OAuth token", `shyo_${"a".repeat(49)}`],
    ["a webhook secret", `whsec_${"a".repeat(24)}`],
    ["a signed token", `eyJ${"a".repeat(10)}.${"a".repeat(6)}.`],
    ["a bearer value", `Bearer ${"a".repeat(24)}`],
    ["a workspace or other real id", ["0199c1d2", "1111", "7222", "8333", "444444444444"].join("-")],
  ])("the check itself sees %s", (name, text) => {
    expect(found(text)).toContain(name);
  });

  it("the plugin cannot be set up without the server's address", () => {
    const manifest = readFileSync(
      join(ROOT, "integrations/claude-plugin/.claude-plugin/plugin.json"),
      "utf8",
    );
    expect(JSON.parse(manifest).userConfig.server_url.required).toBe(true);
  });

  it("the check itself passes the placeholders the documents use", () => {
    expect(found(`shy_YOUR_KEY Bearer YOUR_KEY ${EXAMPLE_ID}000000000001`)).toEqual([]);
  });
});
