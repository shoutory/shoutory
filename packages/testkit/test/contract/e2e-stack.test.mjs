import { strict as assert } from "node:assert";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { isMap, parse, parseDocument } from "yaml";
import { STEPS } from "../../../../scripts/verify.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const OVERRIDE = "e2e/support/compose.e2e.yml";

function filesUnder(directory) {
  return readdirSync(join(root, directory), { withFileTypes: true }).flatMap((entry) => {
    const path = `${directory}/${entry.name}`;
    return entry.isDirectory() ? filesUnder(path) : [path];
  });
}

test("the e2e override pins the mail catcher by digest, publishes only to 127.0.0.1 and holds no credential literal", () => {
  assert.ok(existsSync(join(root, OVERRIDE)), `there is no ${OVERRIDE}`);
  const text = readFileSync(join(root, OVERRIDE), "utf8");
  const { services } = parse(text);
  assert.match(services.mail.image, /^axllent\/mailpit:v1\.35\.0@sha256:[0-9a-f]{64}$/);
  const lines = text.split("\n");
  const at = lines.findIndex((line) => line.includes(services.mail.image));
  assert.match(lines[at - 1], /^\s*# .*\b20\d\d-\d\d-\d\d\b/, "no date above the digest");
  assert.ok(services.mail.environment.MP_DISABLE_VERSION_CHECK, "the update check is not switched off");
  for (const service of Object.values(services)) {
    for (const port of service.ports ?? []) assert.match(String(port), /^127\.0\.0\.1:/);
  }
  const literal = /(password|secret|pepper|kek|token)\w*["']?\s*[:=]\s*["'][A-Za-z0-9+/=_-]{8,}["']/i;
  for (const file of filesUnder("e2e").filter((name) => /\.(ts|yml)$/.test(name))) {
    assert.doesNotMatch(
      readFileSync(join(root, file), "utf8"),
      literal,
      `${file} holds a credential literal`,
    );
  }
});

test("the DNS sidecar is pinned by digest, logs every query, forwards none, and only the app and its workers use it", () => {
  const text = readFileSync(join(root, OVERRIDE), "utf8");
  const { services, configs } = parse(text);
  assert.match(services.dns?.image ?? "", /^coredns\/coredns:1\.15\.0@sha256:[0-9a-f]{64}$/);
  const lines = text.split("\n");
  const at = lines.findIndex((line) => line.includes(services.dns.image));
  assert.match(lines[at - 1], /^\s*# .*\b20\d\d-\d\d-\d\d\b/, "no date above the digest");
  assert.equal(services.dns.ports, undefined, "the sidecar publishes no port");
  const corefile = configs[services.dns.configs[0].source].content;
  assert.match(corefile, /^\s*log\s*$/m, "the Corefile does not log queries");
  assert.doesNotMatch(corefile, /forward|proxy|\bfile\b|\bhosts\b/, "the Corefile answers from somewhere");
  assert.deepEqual(services.shoutory.dns, ["${SHOUTORY_E2E_DNS_IP:-127.0.0.1}"]);
  const withDns = (file) =>
    Object.entries(parse(readFileSync(join(root, file), "utf8")).services)
      .filter(([, service]) => service.dns !== undefined)
      .map(([name]) => name);
  assert.deepEqual(withDns(OVERRIDE), ["shoutory", "worker"], "only what calls a network is pointed at it");
  assert.deepEqual(services.worker, services.shoutory, "a worker is run as the app is");
  // Compose 2.38 drops a tagged entry from a shared node, so a second service reaching it by alias keeps the base value.
  const document = parseDocument(text);
  for (const name of ["shoutory", "worker"]) {
    const service = document.getIn(["services", name], true);
    assert.ok(isMap(service), `${name} is not written out as a map`);
    assert.equal(service.get("env_file", true)?.tag, "!reset", `${name} does not reset env_file itself`);
  }
  assert.deepEqual(withDns("docker/compose.yml"), [], "the self-host file sets no resolver");
});

test("the browser tests' database logs its slow statements and checkpoints, never a parameter, and the log is kept", () => {
  const database = (file) => parse(readFileSync(join(root, file), "utf8")).services.postgres;
  const settings = database(OVERRIDE).command.join(" ");
  for (const setting of [
    "log_min_duration_statement=1000",
    "log_checkpoints=on",
    "log_parameter_max_length=0",
    "log_parameter_max_length_on_error=0",
  ]) {
    assert.ok(settings.includes(`-c ${setting}`), setting);
  }
  // The override replaces the command, so it must keep what the self-host file sets, and only it logs statements.
  const own = database("docker/compose.yml").command;
  assert.deepEqual(database(OVERRIDE).command.slice(0, own.length), own);
  assert.doesNotMatch(own.join(" "), /log_/);
  const stack = readFileSync(join(root, "e2e/support/stack.ts"), "utf8");
  assert.match(stack, /saveLog\([^)]*"postgres\.log",\s*\["postgres"\]\)/);
  assert.match(stack, /saveLog\([^)]*"simulators\.log",\s*\["simulators"\]\)/);
});

// The image names two volumes, and a service that puts nothing of its own there gets a new nameless one at each start.
test("every database image a self-host guide runs is the one the compose file pins, digest included", () => {
  const { services } = parse(readFileSync(join(root, "docker/compose.yml"), "utf8"), { merge: true });
  const folder = join(root, "docs/self-host");
  const named = readdirSync(folder).flatMap(
    (file) => readFileSync(join(folder, file), "utf8").match(/postgres:\d+\.\d[\w.@:-]*/g) ?? [],
  );
  assert.ok(named.length > 0, "a guide runs the database image");
  assert.deepEqual([...new Set(named)], [services.postgres.image]);
});

test("every service of the app's image covers both of the image's volumes", () => {
  const { services } = parse(readFileSync(join(root, "docker/compose.yml"), "utf8"), { merge: true });
  const ours = Object.entries(services).filter(([, service]) => service.image.includes("SHOUTORY_IMAGE"));
  assert.deepEqual(
    ours.map(([name]) => name),
    ["migrate", "shoutory", "worker"],
  );
  for (const [name, service] of ours) {
    const covered = [...(service.tmpfs ?? []), ...(service.volumes ?? []).map((line) => line.split(":")[1])];
    for (const volume of ["/data", "/ledger"])
      assert.ok(covered.includes(volume), `${name} covers no ${volume}`);
  }
});

test("the e2e and image-smoke steps are Docker steps, so a missing Docker is named before Playwright starts", () => {
  for (const name of ["e2e", "image-smoke"]) {
    assert.equal(STEPS.find((step) => step.name === name).docker, true, name);
  }
});
