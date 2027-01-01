import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { APP_HOST } from "../fixtures/simulators-plan";
import { publishable, stackSecrets } from "./canary";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
export const STATE_DIR = `${ROOT}.artifacts/e2e`;
// What the stack says of itself is saved here before it is deleted; a failed run uploads this folder with the traces.
export const SERVER_RESULTS_DIR = `${ROOT}test-results/server`;
// The whole stack is one https origin, as a self-host behind its proxy: the simulators container's TLS server answers
// the app's `.test` name on this published port and passes it on to the app. An https page is a secure context on any
// host, so the secure cookies need no `localhost`.
const HTTPS_PORT = Number(process.env.SHOUTORY_E2E_HTTPS_PORT ?? "443");
export const APP_ORIGIN = `https://${APP_HOST}${HTTPS_PORT === 443 ? "" : `:${HTTPS_PORT}`}`;
const ROLES = ["owner", "app", "worker", "auth", "readonly"] as const;
const FILES = ["-f", "docker/compose.yml", "-f", "e2e/support/compose.e2e.yml"];
export const COMPOSE_EXTRA_VARIABLE = "SHOUTORY_E2E_COMPOSE_EXTRA";

// A run may name more compose files, relative to the repository root and separated by commas: the measurement uses them
// to run the worker as its own service and to run copies. Every compose call of the run, down included, reads the same
// list.
export const composeFiles = (extra = process.env[COMPOSE_EXTRA_VARIABLE]): string[] =>
  extra ? [...FILES, ...extra.split(",").flatMap((file) => ["-f", file])] : FILES;
const STACK_TIMEOUT_MS = 600_000;

export interface Stack {
  readonly project: string;
  readonly mailUrl: string;
  // The host port the simulators container's 443 is published on, and its control listener's.
  readonly simulatorPort: number;
  readonly controlPort: number;
  readonly controlToken: string;
  // Secrets included; only the restore drill hands it on, to run compose itself.
  readonly env: NodeJS.ProcessEnv;
  /** The app's log and the ledger's evidence and outbox rows, written to `SERVER_RESULTS_DIR`; call before `down`. */
  saveServerSide(): void;
  down(): void;
}

const secret = () => randomBytes(24).toString("hex");

// Secrets go to compose through its process environment only.
function runEnvironment(image: string, folders: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const passwords = Object.fromEntries(ROLES.map((role) => [role, secret()]));
  const roleVariables = ROLES.flatMap((role) => {
    const name = role.toUpperCase();
    const url = `postgres://shoutory_${role}:${passwords[role]}@postgres:5432/shoutory`;
    return [
      [`SHOUTORY_DATABASE_PASSWORD_${name}`, passwords[role]],
      [`SHOUTORY_DATABASE_URL_${name}`, url],
    ];
  });
  return {
    ...process.env,
    ...Object.fromEntries(roleVariables),
    ...folders,
    SHOUTORY_IMAGE: image,
    SHOUTORY_E2E_HTTPS_PORT: String(HTTPS_PORT),
    SHOUTORY_E2E_CONTROL_TOKEN: secret(),
    SHOUTORY_POSTGRES_PASSWORD: secret(),
    SHOUTORY_PUBLIC_ORIGIN: APP_ORIGIN,
    // An install with no mail sets neither, and compose then passes neither to the app.
    ...(process.env.SHOUTORY_E2E_NO_MAIL === "true"
      ? { SHOUTORY_MAIL_FROM: undefined, SHOUTORY_SMTP_URL: undefined }
      : {
          SHOUTORY_MAIL_FROM: "Shoutory <noreply@e2e.test>",
          SHOUTORY_SMTP_URL: "smtp://mail:1025?requireTLS=false",
        }),
    SHOUTORY_HMAC_PEPPER: secret(),
    SHOUTORY_SESSION_SECRET: secret(),
    SHOUTORY_ACTIVE_KEY_ID: "k1",
    SHOUTORY_KEK_K1: randomBytes(32).toString("base64"),
    // The key that signs an audit day: an Ed25519 PKCS#8 document, which is this fixed prefix and a 32-byte seed.
    SHOUTORY_AUDIT_SIGNING_KEY_ID: "e2e-audit",
    SHOUTORY_AUDIT_SIGNING_KEY: Buffer.concat([
      Buffer.from("302e020100300506032b657004220420", "hex"),
      randomBytes(32),
    ]).toString("base64"),
  };
}

function compose(
  project: string,
  env: NodeJS.ProcessEnv,
  args: string[],
  allowFailure = false,
  maxBuffer = 1024 * 1024,
) {
  const result = spawnSync("docker", ["compose", "-p", project, ...composeFiles(), ...args], {
    cwd: ROOT,
    env,
    encoding: "utf8",
    timeout: STACK_TIMEOUT_MS,
    maxBuffer,
  });
  if (result.status !== 0 && !allowFailure) {
    const tail = `${result.stderr}`.trim().split("\n").slice(-8).join(" | ");
    throw new Error(`docker compose ${args[0]} exited ${result.status}: ${tail}`);
  }
  return result;
}

// Global setup puts the stack's environment in the process's own only for the restore drill, so any other spec that
// calls this fails here, not in compose.
export function composeInStack(args: string[], allowFailure = false, extra: NodeJS.ProcessEnv = {}) {
  const project = process.env.SHOUTORY_E2E_PROJECT;
  if (!project || !process.env.SHOUTORY_POSTGRES_PASSWORD) {
    throw new Error(
      "the stack has not handed its environment to the specs (SHOUTORY_E2E_RESTORE is not true)",
    );
  }
  return compose(project, { ...process.env, ...extra }, args, allowFailure);
}

const PREFIX = "shoutory-e2e-";

/** What an interrupted earlier run left behind: its compose projects, built images and saved session. */
function removeStale(): void {
  const listed = spawnSync("docker", ["compose", "ls", "--all", "--format", "json"], { encoding: "utf8" });
  const projects = listed.status === 0 ? (JSON.parse(listed.stdout || "[]") as Array<{ Name: string }>) : [];
  for (const { Name } of projects.filter(({ Name }) => Name.startsWith(PREFIX))) {
    spawnSync("docker", ["compose", "-p", Name, "down", "--volumes", "--remove-orphans"], {
      stdio: "ignore",
    });
  }
  const images = spawnSync("docker", ["images", "--format", "{{.Repository}}:{{.Tag}}"], {
    encoding: "utf8",
  });
  for (const image of images.stdout.split("\n").filter((name) => name.startsWith(PREFIX))) {
    spawnSync("docker", ["image", "rm", "--force", image], { stdio: "ignore" });
  }
  rmSync(STATE_DIR, { recursive: true, force: true });
}

const OWNER = "e2e-owner";
const REMOVE_BY = "2099-01-01";

// The migrations seed no flags, so the flags screen would have nothing to show.
export function plantedFlags() {
  return {
    live: { key: "e2e_live_flag", owner: OWNER, removeBy: REMOVE_BY, defaultOn: false },
    defaultOn: { key: "e2e_default_on_flag", owner: OWNER, removeBy: REMOVE_BY, defaultOn: true },
    expired: { key: "e2e_expired_flag", owner: OWNER, removeBy: "2000-01-01", defaultOn: false },
  } as const;
}

// The flag table has no app grant, so the rows go in as the database superuser.
function plantFlags(project: string, env: NodeJS.ProcessEnv): void {
  const rows = Object.values(plantedFlags()).map(
    (flag) =>
      `('${flag.key}', 'planted by the e2e stack', '${flag.owner}', date '${flag.removeBy}', ${flag.defaultOn})`,
  );
  // The writing features are off as shipped; this instance turns them on for the journeys that read them.
  const writing = `INSERT INTO app.feature_flag_overrides (flag_key, scope, scope_id, "on") VALUES ('ai-writing', 'instance', NULL, true);`;
  const sql = `INSERT INTO app.feature_flags (key, description, owner, remove_by, default_on) VALUES ${rows.join(", ")}; ${writing}`;
  const asSuperuser = ["psql", "-U", "postgres", "-d", "shoutory", "-v", "ON_ERROR_STOP=1"];
  compose(project, env, ["exec", "-T", "postgres", ...asSuperuser, "-c", sql]);
}

/** The DNS sidecar starts first, because the app's `dns:` needs its address, which only exists once it runs. */
function startSidecar(project: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  compose(project, env, ["up", "--detach", "--wait", "dns"]);
  const id = compose(project, env, ["ps", "--quiet", "dns"]).stdout.trim();
  // The address on the stack's own network, named: a container on two networks would otherwise give two addresses.
  const format = `{{(index .NetworkSettings.Networks "${project}_default").IPAddress}}`;
  const inspected = spawnSync("docker", ["inspect", "--format", format, id], { encoding: "utf8" });
  const address = inspected.stdout.trim();
  if (!address) throw new Error("the DNS sidecar has no address on the stack's network");
  return { ...env, SHOUTORY_E2E_DNS_IP: address };
}

const publishedPort = (project: string, env: NodeJS.ProcessEnv, service: string, inside: string): number => {
  const port = compose(project, env, ["port", service, inside]).stdout.trim().split(":").at(-1);
  if (!port) throw new Error(`${service} has no published port`);
  return Number(port);
};

// No payload, external id or text: only the states, times and counts that say whether a read-back ran and what became of
// the event that carries it. The outbox keeps no error; the app's log does.
const LEDGER_DUMPS = {
  "evidence.csv": `SELECT w.organization_id, e.workspace_id, e.operation_id, e.part_index, e.kind, e.level, e.outcome_kind,
    e.observed_at, e.source FROM app.operation_evidence AS e JOIN app.workspaces AS w ON w.id = e.workspace_id
    ORDER BY e.observed_at`,
  "outbox.csv": `SELECT w.organization_id, o.workspace_id, o.type, o.payload ->> 'operation_id' AS operation_id, o.created_at,
    o.dispatched_at, o.dead_at, o.claimed_until, o.attempts FROM app.outbox AS o
    LEFT JOIN app.workspaces AS w ON w.id = o.workspace_id ORDER BY o.created_at`,
};

// A call that failed to run or ended early (an output over the buffer included) says so at the end of its file.
const failureNote = (result: { error?: Error; status: number | null }): string => {
  if (result.error) return `\n[the call failed: ${result.error.message}]\n`;
  return result.status === 0 ? "" : `\n[the call ended with exit ${result.status}]\n`;
};

function saveLog(project: string, env: NodeJS.ProcessEnv, file: string, services: string[]): void {
  const args = ["logs", "--no-color", "--timestamps", ...services];
  const logs = compose(project, env, args, true, LOG_BUFFER_BYTES);
  // The folder is uploaded for anyone to read, so a log that holds a secret of the stack is not written.
  const log = publishable(`${logs.stdout}${logs.stderr}`, stackSecrets(env));
  writeFileSync(`${SERVER_RESULTS_DIR}/${file}`, `${log}${failureNote(logs)}`);
}

function saveServerSide(project: string, env: NodeJS.ProcessEnv): void {
  mkdirSync(SERVER_RESULTS_DIR, { recursive: true });
  saveLog(project, env, "shoutory.log", ["shoutory", "worker"]);
  // Apart from the app's, so that one being withheld does not take the other with it.
  saveLog(project, env, "postgres.log", ["postgres"]);
  // The front end's broken connections are in this one.
  saveLog(project, env, "simulators.log", ["simulators"]);
  const asSuperuser = ["psql", "-U", "postgres", "-d", "shoutory", "-v", "ON_ERROR_STOP=1"];
  for (const [file, query] of Object.entries(LEDGER_DUMPS)) {
    const copy = `COPY (${query}) TO STDOUT WITH CSV HEADER`;
    const dump = compose(
      project,
      env,
      ["exec", "-T", "postgres", ...asSuperuser, "-c", copy],
      true,
      DUMP_BUFFER_BYTES,
    );
    writeFileSync(`${SERVER_RESULTS_DIR}/${file}`, `${dump.stdout}${dump.stderr}${failureNote(dump)}`);
  }
}

/**
 * `folders` are the simulators' certificate and bundle folders (compose reads them from the environment). With
 * `published` the stack runs that published image as it is; otherwise it builds the checkout's.
 */
export function startStack(folders: NodeJS.ProcessEnv, published?: string): Stack {
  removeStale();
  const project = `${PREFIX}${randomBytes(4).toString("hex")}`;
  const image = published ?? `${project}:local`;
  const down = () => {
    compose(project, runEnvironment(image, folders), ["down", "--volumes", "--remove-orphans"], true);
    // A published image was not built here and may be in use by others on the machine.
    if (!published) spawnSync("docker", ["image", "rm", "--force", image], { stdio: "ignore" });
    rmSync(STATE_DIR, { recursive: true, force: true });
  };
  try {
    const env = startSidecar(project, runEnvironment(image, folders));
    const build = published ? "--no-build" : "--build";
    compose(project, env, ["up", "--detach", build, "--wait", "--wait-timeout", "300"]);
    const mailPort = publishedPort(project, env, "mail", "8025");
    const simulatorPort = publishedPort(project, env, "simulators", "443");
    const controlPort = publishedPort(project, env, "simulators", "8080");
    const controlToken = env.SHOUTORY_E2E_CONTROL_TOKEN ?? "";
    // The flags are for the browser journeys, and an earlier release's database has no such flags to set.
    if (!published) plantFlags(project, env);
    return {
      project,
      mailUrl: `http://127.0.0.1:${mailPort}`,
      simulatorPort,
      controlPort,
      controlToken,
      env,
      saveServerSide: () => saveServerSide(project, env),
      down,
    };
  } catch (error) {
    down();
    throw error;
  }
}

const LOG_BUFFER_BYTES = 64 * 1024 * 1024;
// A dump of every table after a long run is far larger than a log.
const DUMP_BUFFER_BYTES = 512 * 1024 * 1024;

function dockerOutput(args: string[], maxBuffer = LOG_BUFFER_BYTES): { stdout: string; stderr: string } {
  const result = spawnSync("docker", args, { encoding: "utf8", maxBuffer });
  if (result.error || result.status !== 0) {
    const reason = result.error?.message ?? `exit ${result.status}: ${result.stderr.trim().slice(-300)}`;
    throw new Error(`docker ${args[0]} failed: ${reason}`);
  }
  return result;
}

/** The link `shoutory admin link` prints in the app's container, as the operator reads it. */
export function printedAdminLink(container = containerOf("shoutory")): string {
  const command = ["/nodejs/bin/node", "/app/apps/api/dist/main.js", "admin", "link"];
  const printed = dockerOutput(["exec", container, ...command]).stdout.split("\n");
  const link = printed.find((line) => line.startsWith(APP_ORIGIN));
  if (!link) throw new Error("`admin link` printed no link");
  return link.trim();
}

// Names of the stack's own services never reach the sidecar. Nothing is filtered out here: an unexpected name is for
// the caller to see.
export function lookedUpNames(): string[] {
  const logs = dockerOutput(["logs", containerOf("dns")]);
  const queries = `${logs.stdout}${logs.stderr}`.matchAll(/"[A-Z0-9]+ IN (\S+) (?:udp|tcp) /g);
  return [...new Set([...queries].map(([, name]) => (name ?? "").replace(/\.$/, "").toLowerCase()))].sort();
}

export function containerOf(service: string): string {
  const project = process.env.SHOUTORY_E2E_PROJECT;
  if (!project) throw new Error("the stack has not published its project name");
  const filters = [
    `label=com.docker.compose.project=${project}`,
    `label=com.docker.compose.service=${service}`,
  ];
  const found = dockerOutput(["ps", "--all", "--quiet", ...filters.flatMap((f) => ["--filter", f])]);
  const id = found.stdout.trim();
  if (!id) throw new Error(`the stack has no ${service} container`);
  return id;
}

/**
 * The two compose-shaped calls `scanStack` makes (`exec -T <service> <command>` and `logs <service>`), answered with
 * `docker` itself, because the specs hold no compose environment: only the restore drill is handed the stack's secrets.
 */
export function stackRun(args: string[]): string {
  const [verb, ...rest] = args;
  if (verb === "exec") {
    const [service = "", ...command] = rest.filter((word) => word !== "-T");
    return dockerOutput(["exec", containerOf(service), ...command], DUMP_BUFFER_BYTES).stdout;
  }
  if (verb === "logs") {
    const logs = dockerOutput(["logs", containerOf(rest.at(-1) ?? "")], DUMP_BUFFER_BYTES);
    return `${logs.stdout}${logs.stderr}`;
  }
  throw new Error(`the stack does not run "${verb}" this way`);
}

// A resolver that is refused a name may retry it under each search domain, so the sidecar sees those forms too. No
// `search` line is a valid answer: there are none. The image has no shell, so its own node reads the file.
export function appSearchDomains(): string[] {
  const read = "process.stdout.write(require('node:fs').readFileSync('/etc/resolv.conf', 'utf8'))";
  const file = dockerOutput(["exec", containerOf("shoutory"), "/nodejs/bin/node", "-e", read]).stdout;
  const line = file.split("\n").findLast((entry) => /^search\s/.test(entry));
  const domains = line ? line.trim().split(/\s+/).slice(1) : [];
  return domains.map((domain) => domain.toLowerCase().replace(/\.$/, ""));
}
