import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const read = (file) => readFileSync(join(root, file), "utf8");

test("the restore project exists only when SHOUTORY_E2E_RESTORE is true, follows the journey, and the founder project ignores the spec", () => {
  const config = read("e2e/playwright.config.ts");
  assert.match(
    config,
    /process\.env\.SHOUTORY_E2E_RESTORE === "true"/,
    "the project is not gated by the variable",
  );
  const project = /name: "restore",[^}]*?dependencies: \["journey"\]/s;
  assert.match(config, project, "no restore project that depends on the journey only");
  const spec = /const RESTORE = "restore-drill\.spec\.ts";/;
  assert.match(config, spec, "the drill's spec file is not named once");
  const founder = /name: "founder",\s*testIgnore: \[[^\]]*RESTORE[^\]]*\]/s;
  assert.match(config, founder, "the founder project would run the drill with the other specs");
  const failsFast = /RESTORE_RUN && ![^;]*\)\s*\{?\s*throw new Error\([^;]*--project restore/s;
  assert.match(
    config,
    failsFast,
    "a run with the switch set but another project selected does not stop with an error",
  );
  assert.match(
    config,
    /projects: RESTORE_RUN[\s\S]*:\s*shardOf\(FULL, process\.env\.SHOUTORY_E2E_SHARD\),\s*\}\);/,
    "the default projects are not one list, cut to a shard only by the shard variable",
  );
});

test("every PostgreSQL image the self-host guides run is the one the compose file runs", () => {
  const image = /postgres:[\w.-]+@sha256:[0-9a-f]+/g;
  const [used, ...more] = read("docker/compose.yml").match(image) ?? [];
  assert.ok(used !== undefined && more.length === 0, "the compose file does not name one PostgreSQL image");
  const guides = readdirSync(join(root, "docs/self-host")).filter((name) => name.endsWith(".md"));
  const named = guides.flatMap((name) =>
    (read(`docs/self-host/${name}`).match(image) ?? []).map((found) => ({ name, found })),
  );
  assert.ok(named.length > 0, "no guide names the image");
  assert.deepEqual(
    named.filter(({ found }) => found !== used),
    [],
  );
});

test("every command in the guide's backup and restore blocks is one the drill runs", () => {
  const commands = new Set(Object.values(JSON.parse(read("e2e/support/restore-commands.json"))));
  const guide = read("docs/self-host/backup-restore.md").replaceAll("\r\n", "\n");
  const steps = guide.slice(
    guide.indexOf("\n## Take a backup\n"),
    guide.indexOf("\n## What `restore` does\n"),
  );
  const written = [...steps.matchAll(/^ *```\w*\n([\s\S]*?)^ *```$/gm)].flatMap((block) =>
    block[1].split("\n").map((line) => line.trim()),
  );
  const run = read("e2e/support/restore.ts");
  assert.ok(written.length > 10, "the blocks were not found");
  assert.deepEqual(
    written.filter((line) => line.startsWith("docker ") && !commands.has(line)),
    [],
  );
  for (const name of Object.keys(JSON.parse(read("e2e/support/restore-commands.json")))) {
    assert.match(run, new RegExp(`COMMANDS\\.${name}\\b`), `the drill never runs the ${name} command`);
  }
});

test("every command the drill runs appears verbatim in the guide, and the guide says what secrets check says of a wrong key", () => {
  const commands = JSON.parse(read("e2e/support/restore-commands.json"));
  const guide = read("docs/self-host/backup-restore.md");
  for (const [name, command] of Object.entries(commands)) {
    assert.ok(guide.includes(command), `the guide lacks the ${name} command: ${command}`);
  }
  assert.match(
    guide,
    /same key id is named as `cannot be opened with the loaded key/i,
    "the guide does not say how a wrong key under the same id is named",
  );
});
