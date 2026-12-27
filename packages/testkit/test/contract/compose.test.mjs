import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const compose = readFileSync(join(root, "docker/compose.yml"), "utf8");
// Compose merges `<<` keys, so the file is read the way it reads it.
const { services } = parse(compose, { merge: true });
const IMAGE = "${SHOUTORY_IMAGE:-ghcr.io/shoutory/shoutory:stable}";
const SENSITIVE = /PASSWORD|SECRET|PEPPER|KEK|_URL/;
const SERVERS = ["shoutory", "worker"];
// The most connections a copy of each role holds, and what PostgreSQL keeps for superusers.
const ALL_CEILING = 75;
const WORKER_CEILING = 54;
const RESERVED = 3;

test("compose runs PostgreSQL by digest, the one-shot migrate, the app and its workers: no Redis, no MinIO", () => {
  assert.deepEqual(Object.keys(services).sort(), ["migrate", "postgres", "shoutory", "worker"]);
  assert.match(services.postgres.image, /^postgres:18[\w.-]*@sha256:[0-9a-f]{64}$/);
  assert.doesNotMatch(compose, /redis|minio/i);
});

test("every healthcheck command is a list of strings, so compose accepts the file", () => {
  for (const [name, service] of Object.entries(services)) {
    for (const part of service.healthcheck?.test ?? []) assert.equal(typeof part, "string", name);
  }
});

test("the database healthcheck connects over TCP, because the init-time server listens on its socket only", () => {
  assert.match(services.postgres.healthcheck.test.join(" "), /pg_isready .*-h 127\.0\.0\.1/);
});

test("the app starts only after migrate completed, and migrate runs once with the owner role alone", () => {
  assert.equal(services.shoutory.depends_on.migrate.condition, "service_completed_successfully");
  assert.equal(services.migrate.restart, "no");
  assert.deepEqual(services.migrate.command, ["migrate"]);
  const urls = Object.keys(services.migrate.environment).filter((key) =>
    key.startsWith("SHOUTORY_DATABASE_URL_"),
  );
  assert.deepEqual(urls, ["SHOUTORY_DATABASE_URL_OWNER"]);
});

test("migrate covers the image's /data and /ledger, so a run leaves no nameless volume behind", () => {
  for (const folder of ["/data", "/ledger"]) assert.ok(services.migrate.tmpfs.includes(folder), folder);
});

test("compose: migrate, the app and the workers drop ALL capabilities and set no-new-privileges", () => {
  for (const name of ["migrate", ...SERVERS]) {
    assert.deepEqual(services[name].cap_drop, ["ALL"], name);
    assert.deepEqual(services[name].security_opt, ["no-new-privileges:true"], name);
  }
});

test("a worker is the app's own image and settings with the worker role, and none starts unless asked", () => {
  const { shoutory: app, worker } = services;
  assert.deepEqual(worker.deploy, { replicas: "${SHOUTORY_WORKERS:-0}" });
  assert.equal(worker.ports, undefined, "a worker publishes no port");
  for (const key of ["read_only", "tmpfs", "volumes", "restart", "stop_grace_period", "depends_on"])
    assert.deepEqual(worker[key], app[key], key);
  for (const key of ["env_file", "healthcheck"]) assert.deepEqual(worker[key], app[key], key);
  const own = ["SHOUTORY_ROLE", "SHOUTORY_INSTANCE_NAME", "SHOUTORY_COMPOSE", "SHOUTORY_DATABASE_URL_AUTH"];
  const shared = (service) =>
    Object.fromEntries(Object.entries(service.environment).filter(([name]) => !own.includes(name)));
  assert.deepEqual(shared(worker), shared(app));
  assert.equal(worker.environment.SHOUTORY_ROLE, "worker");
});

test("a worker is given no address of the auth role", () => {
  assert.equal(Object.keys(services.worker.environment).includes("SHOUTORY_DATABASE_URL_AUTH"), false);
  assert.equal(Object.keys(services.shoutory.environment).includes("SHOUTORY_DATABASE_URL_AUTH"), true);
});

// One name for every worker would list them as one server.
test("a worker is given no name of its own, and only the app says that compose runs it", () => {
  assert.equal(Object.keys(services.worker.environment).includes("SHOUTORY_INSTANCE_NAME"), false);
  assert.equal(services.shoutory.environment.SHOUTORY_COMPOSE, "1");
  assert.equal(Object.keys(services.shoutory.environment).includes("SHOUTORY_WORKERS"), false);
});

test("the database takes the app and two workers at once, and the operator can raise it", () => {
  const setting = services.postgres.command.join(" ");
  const [, most] = /^postgres -c max_connections=\$\{SHOUTORY_MAX_CONNECTIONS:-(\d+)\}$/.exec(setting) ?? [];
  assert.ok(Number(most) >= ALL_CEILING + 2 * WORKER_CEILING + RESERVED, setting);
});

test("migrate, the app and the workers are one image, which compose can also build", () => {
  for (const name of ["migrate", ...SERVERS]) {
    assert.equal(services[name].image, IMAGE, name);
    const args = { SHOUTORY_SOURCE_COMMIT: "${SHOUTORY_SOURCE_COMMIT:-}" };
    assert.deepEqual(services[name].build, { context: "..", dockerfile: "docker/Dockerfile", args }, name);
  }
});

test("the app has a read-only root, a tmpfs /tmp, a /data volume and the all role by default", () => {
  const app = services.shoutory;
  assert.equal(app.read_only, true);
  assert.ok(app.tmpfs.includes("/tmp"), "no tmpfs on /tmp");
  for (const folder of ["/data", "/ledger"]) {
    assert.ok(
      app.volumes.some((volume) => volume.split(":")[1] === folder),
      `no ${folder} volume`,
    );
  }
  assert.equal(app.environment.SHOUTORY_ROLE, "${SHOUTORY_ROLE:-all}");
});

test("compose binds every published port to 127.0.0.1 and never uses host networking", () => {
  const ports = Object.values(services).flatMap((service) => service.ports ?? []);
  assert.ok(ports.length >= 1, "no published port was found");
  for (const port of ports) assert.match(port, /^127\.0\.0\.1:\d+:\d+$/);
  assert.doesNotMatch(compose, /network_mode/);
  assert.doesNotMatch(compose, /0\.0\.0\.0/);
});

test("compose takes every credential from the environment and refuses an unset one", () => {
  const entries = Object.values(services).flatMap((service) => Object.entries(service.environment ?? {}));
  const sensitive = entries.filter(([key]) => SENSITIVE.test(key));
  assert.ok(sensitive.length >= 6, "the superuser and the role passwords must be listed");
  // The optional S3, mail server and previous pepper settings are passed through unset (no value).
  const optional = (key) =>
    key.startsWith("SHOUTORY_S3_") || ["SHOUTORY_SMTP_URL", "SHOUTORY_HMAC_PEPPER_PREVIOUS"].includes(key);
  for (const [key, value] of sensitive.filter(([name]) => !optional(name)))
    assert.match(String(value), /^\$\{[A-Z0-9_]+:\?[^}]+\}$/, key);
});

test("compose starts with no mail server: both mail settings pass through only when they are set", () => {
  for (const name of ["SHOUTORY_SMTP_URL", "SHOUTORY_MAIL_FROM"]) {
    assert.ok(Object.keys(services.shoutory.environment).includes(name), name);
    assert.equal(services.shoutory.environment[name], null, `${name} is passed through with no value`);
  }
});

test("the app and the workers receive no owner or readonly database URL and no database password", () => {
  for (const name of SERVERS) {
    const keys = Object.keys(services[name].environment);
    assert.deepEqual(
      keys.filter((key) => /DATABASE_URL_(OWNER|READONLY)|DATABASE_PASSWORD_/.test(key)),
      [],
      name,
    );
  }
});

// A key named in `environment` would fix the set of key ids, so a retired key could not reach the app during a rotation.
test("the app reads its keys from a required, git-ignored keys file, so a retired and an active KEK both reach it", () => {
  const app = services.shoutory;
  const files = (app.env_file ?? []).map((entry) => (typeof entry === "string" ? { path: entry } : entry));
  assert.equal(files.length, 1);
  assert.equal(files[0].required, true);
  assert.deepEqual(
    Object.keys(app.environment).filter((key) => /^SHOUTORY_(KEK_|ACTIVE_KEY_ID)/.test(key)),
    [],
  );
  const ignored = readFileSync(join(root, ".gitignore"), "utf8").split(/\r?\n/);
  assert.ok(ignored.includes(`docker/${files[0].path}`), "the keys file must be git-ignored");
});

test("the app passes the OTLP endpoint and headers when they are set where compose runs", () => {
  const keys = Object.keys(services.shoutory.environment);
  for (const name of ["OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_HEADERS"]) {
    assert.ok(keys.includes(name), name);
    assert.equal(services.shoutory.environment[name], null, `${name} is passed through with no value`);
  }
});

test("the app passes the status token and the worker's health port only when they are set", () => {
  for (const name of ["SHOUTORY_STATUS_TOKEN", "SHOUTORY_WORKER_HEALTH_PORT"]) {
    assert.ok(Object.keys(services.shoutory.environment).includes(name), name);
    assert.equal(services.shoutory.environment[name], null, `${name} is passed through with no value`);
  }
});

test("the app's healthcheck asks the port of its role, and the worker's health port is published nowhere", () => {
  assert.match(services.shoutory.healthcheck.test.at(-1), /SHOUTORY_WORKER_HEALTH_PORT \|\| 3001/);
  assert.deepEqual(services.shoutory.ports, ["127.0.0.1:3000:3000"]);
});

// Compose removes a name listed with no value when the host does not set it, so the image's own value goes too.
test("no name the image sets is listed in an environment without a value", () => {
  const dockerfile = readFileSync(join(root, "docker/Dockerfile"), "utf8");
  const final = dockerfile.split(/^FROM /m).at(-1);
  const set = [...final.matchAll(/^ENV ([A-Z0-9_]+)=/gm)].map((match) => match[1]);
  assert.ok(set.includes("SHOUTORY_FFPROBE_PATH"), "the ENV lines of the final image were not read");
  for (const [name, service] of Object.entries(services)) {
    const unset = set.filter((key) => service.environment?.[key] === null);
    assert.deepEqual(unset, [], name);
  }
});

test("every README operator variable is in a compose service environment", () => {
  const readme = readFileSync(join(root, "README.md"), "utf8");
  const table = readme.slice(readme.indexOf("## Configuration"));
  // The image sets these; the published port fixes the listen port and address, so compose does not pass them.
  const exempt = new Set([
    "SHOUTORY_RELEASE_CHANNEL",
    "SHOUTORY_WEB_ROOT",
    "SHOUTORY_FFPROBE_PATH",
    "SHOUTORY_FFMPEG_PATH",
    "SHOUTORY_DATA_DIR",
    "SHOUTORY_LEDGER_DIR",
    "SHOUTORY_PORT",
    "SHOUTORY_HOST",
  ]);
  const present = new Set(Object.values(services).flatMap((s) => Object.keys(s.environment ?? {})));
  const missing = [];
  for (const [, cell] of table.matchAll(/^\| (`[^|]+?`)\s+\|/gm)) {
    const names = [...cell.matchAll(/`(SHOUTORY_[A-Z0-9_<>]+)`/g)].map((m) => m[1]);
    const prefix = names[0]?.replace(/[A-Z]+$/, "") ?? "";
    for (const m of cell.matchAll(/`_([A-Z]+)`/g)) names.push(`${prefix}${m[1]}`);
    for (const name of names) {
      const keyFile =
        /^SHOUTORY_(KEK_<ID>|ACTIVE_KEY_ID|AUDIT_SIGNING_KEY|AUDIT_SIGNING_KEY_ID|AUDIT_PUBLIC_KEY_<ID>)$/.test(
          name,
        ) && services.shoutory.env_file;
      const found = keyFile || present.has(name);
      if (!found && !exempt.has(name)) missing.push(name);
    }
  }
  assert.deepEqual(missing, []);
});
