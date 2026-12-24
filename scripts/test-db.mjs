#!/usr/bin/env node
// The local database of the integration tests. `up` starts it (or this checkout's own stopped one), checks the roles
// and prints the variables the tests read; `down` removes it with its data. A container this checkout did not start is
// never touched. The values are the development ones of the README; the API refuses them at start-up.
// Usage: eval "$(node scripts/test-db.mjs up)", later node scripts/test-db.mjs down
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const checkout = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NAME = "shoutory-test-pg";
const LABEL = "shoutory.test-db";
const READY_TRIES = 120;
const ROLES = ["owner", "app", "worker", "auth", "readonly"];
const password = (role) => `${role}-dev-password`;
const address = (user, secret) => `postgres://${user}:${secret}@localhost:5432/shoutory`;

// name|can log in|superuser|bypasses row security
export const ROLE_ROWS = [...ROLES, "definer"]
  .map((role) => `shoutory_${role}|${role === "definer" ? "f" : "t"}|f|f`)
  .sort();
const ROLE_QUERY =
  "SELECT rolname, rolcanlogin, rolsuper, rolbypassrls FROM pg_roles WHERE rolname LIKE 'shoutory\\_%'";

const docker = (args) => spawnSync("docker", args, { encoding: "utf8" });

function must(run, args) {
  const { status, stdout, stderr, error } = run(args);
  if (status !== 0) throw new Error(`docker ${args[0]} failed: ${error?.message ?? stderr}`);
  return stdout;
}

// Whether the container exists; throws when it is not this checkout's, or when Docker does not say.
function ours(run, root) {
  const format = `{{ index .Config.Labels "${LABEL}" }}`;
  const { status, stdout, stderr, error } = run(["container", "inspect", "--format", format, NAME]);
  if (status !== 0) {
    if (/no such container/i.test(stderr)) return false;
    throw new Error(`docker did not answer: ${error?.message ?? stderr}`);
  }
  if (stdout.trim() === root) return true;
  throw new Error(`the container ${NAME} is one this checkout did not start; it is left alone`);
}

function create(run, root) {
  const compose = readFileSync(join(checkout, "docker/compose.yml"), "utf8");
  const image = compose.match(/image: (postgres:\S+)/)[1];
  const env = [
    "POSTGRES_DB=shoutory",
    "POSTGRES_PASSWORD=postgres-dev-password",
    ...ROLES.map((role) => `SHOUTORY_DATABASE_PASSWORD_${role.toUpperCase()}=${password(role)}`),
  ];
  const script = join(checkout, "docker/postgres/init.sql");
  must(run, [
    ...["run", "-d", "--name", NAME, "--label", `${LABEL}=${root}`, "-p", "127.0.0.1:5432:5432"],
    ...env.flatMap((value) => ["-e", value]),
    ...["--mount", `type=bind,source=${script},target=/docker-entrypoint-initdb.d/init.sql,readonly`],
    image,
  ]);
}

// Only the server that has run the role script listens on TCP; the one that runs it answers on the socket alone.
async function waitUntilReady(run, sleep) {
  const probe = ["exec", NAME, "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-d", "shoutory"];
  for (let tried = 0; tried < READY_TRIES; tried += 1) {
    if (run(probe).status === 0) return;
    await sleep(500);
  }
  throw new Error(`the database did not answer; read docker logs ${NAME}`);
}

function checkRoles(run) {
  const psql = ["exec", NAME, "psql", "-U", "postgres", "-d", "shoutory", "-tA", "-c", ROLE_QUERY];
  const found = must(run, psql).trim().split(/\r?\n/).sort();
  if (found.join() !== ROLE_ROWS.join()) {
    throw new Error(`the database roles are not those of docker/postgres/init.sql: ${found.join(", ")}`);
  }
}

const exports = () => [
  ...ROLES.map(
    (role) =>
      `export SHOUTORY_DATABASE_URL_${role.toUpperCase()}=${address(`shoutory_${role}`, password(role))}`,
  ),
  `export SHOUTORY_TEST_ADMIN_URL=${address("postgres", "postgres-dev-password")}`,
];

export async function up({ run = docker, root = checkout, sleep = delay } = {}) {
  if (ours(run, root)) must(run, ["start", NAME]);
  else create(run, root);
  await waitUntilReady(run, sleep);
  checkRoles(run);
  return exports();
}

export function down({ run = docker, root = checkout } = {}) {
  if (ours(run, root)) must(run, ["rm", "-f", "-v", NAME]);
}

if (import.meta.main) {
  try {
    const command = process.argv[2];
    if (command === "up") process.stdout.write(`${(await up()).join("\n")}\n`);
    else if (command === "down") down();
    else throw new Error("usage: test-db.mjs up|down");
  } catch (error) {
    process.stderr.write(`test-db: ${error.message}\n`);
    // `eval "$(... up)" && next` reads only this output, so it has to fail by itself.
    process.stdout.write("false\n");
    process.exitCode = 1;
  }
}
