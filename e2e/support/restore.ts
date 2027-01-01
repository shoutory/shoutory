import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { test } from "@playwright/test";
import { FOUNDER_STATE } from "./journey";
import { composeInStack, STATE_DIR } from "./stack";

type Step =
  | "dump"
  | "copyOut"
  | "saveMedia"
  | "saveLedger"
  | "removeDump"
  | "listAlone"
  | "checkCopy"
  | "checkList"
  | "checkRemove"
  | "analyze"
  | "copyIn"
  | "restore"
  | "makeVolumes"
  | "putMedia"
  | "putLedger"
  | "migrate"
  | "replay"
  | "secretsCheck";

// The commands of the backup guide, word for word; a contract test keeps the guide and this file the same.
const COMMANDS = JSON.parse(
  readFileSync(new URL("./restore-commands.json", import.meta.url), "utf8"),
) as Record<Step, string>;
const DUMP_FILE = `${STATE_DIR}/shoutory.dump`;
const VOLUMES = ["postgres-data", "shoutory-data", "shoutory-ledger"] as const;
// What the guide's two settings files hold.
const SETTINGS = /^SHOUTORY_(KEK_|ACTIVE_KEY_ID$|SESSION_SECRET$|HMAC_PEPPER|DATABASE_|POSTGRES_PASSWORD$)/;
const STEP_MS = 30_000;
const FRESH_MARGIN_MS = 1_000;

interface Ran {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

// The guide's own `./shoutory.dump` is the run's state folder here.
function guide(command: string, allowFailure = false): Ran {
  const args = command
    .replace(/^docker compose /, "")
    .split(" ")
    .map((word) => (word === "./shoutory.dump" ? DUMP_FILE : word));
  const result = composeInStack(args, allowFailure);
  return { status: result.status ?? 1, stdout: `${result.stdout}`, stderr: `${result.stderr}` };
}

const project = () => process.env.SHOUTORY_E2E_PROJECT ?? "";
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

function psql(sql: string): string {
  const args = ["exec", "-T", "postgres", "psql", "-U", "postgres", "-d", "shoutory", "-qAt", "-c", sql];
  return composeInStack(args).stdout.trim();
}

// What a restore must give back, read in one superuser call while the app is down: the first row is counted as the
// superuser, the second as the app role (SET ROLE keeps no tenant context, so row security shows it nothing).
const FACTS_SQL = `
SELECT (SELECT count(*) FROM app.workspaces),
  (SELECT count(*) FROM app.workspace_members),
  (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname IN ('app', 'auth') AND c.relkind IN ('r', 'p') AND c.relforcerowsecurity),
  (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname IN ('app', 'auth') AND c.relkind IN ('r', 'p') AND c.relrowsecurity
       AND NOT c.relforcerowsecurity),
  (SELECT rolbypassrls FROM pg_roles WHERE rolname = 'shoutory_app');
SET ROLE shoutory_app;
SELECT count(*) FROM app.workspaces;`;

export interface DatabaseFacts {
  readonly workspaces: number;
  readonly members: number;
  readonly forced: number;
  readonly enabledNotForced: number;
  readonly bypassRls: boolean;
  readonly visibleRows: number;
}

export function databaseFacts(): DatabaseFacts {
  const [row = "", visible = ""] = psql(FACTS_SQL).split("\n");
  const [workspaces, members, forced, enabledNotForced, bypass] = row.split("|");
  return {
    workspaces: Number(workspaces),
    members: Number(members),
    forced: Number(forced),
    enabledNotForced: Number(enabledNotForced),
    bypassRls: bypass === "t",
    visibleRows: Number(visible),
  };
}

function docker(args: readonly string[]): void {
  const done = spawnSync("docker", args, { encoding: "utf8" });
  if (done.status !== 0) throw new Error(`docker ${args.join(" ")} failed: ${done.stderr.trim()}`);
}

// The guide's volume commands: `<project>` is the run's project, and the current folder is the run's state folder.
function onVolume(command: string): void {
  const word = (one: string) =>
    one
      .replace("<project>", project())
      .replace(/^"\$\{PWD\}:/, `${STATE_DIR}:`)
      .replace(/"$/, "");
  docker(command.split(" ").slice(1).map(word));
}

export function takeBackup(): void {
  guide(COMMANDS.dump);
  guide(COMMANDS.copyOut);
  guide(COMMANDS.removeDump);
  onVolume(COMMANDS.saveMedia);
  onVolume(COMMANDS.saveLedger);
}

/**
 * The machine is lost: the database, the media, the ledger and the settings. The settings come back from their copy
 * with the function returned; the run keeps them in its environment, so no file of the checkout holds them.
 */
export function loseTheMachine(): () => void {
  composeInStack(["rm", "--stop", "--force", "shoutory", "migrate", "postgres"]);
  for (const volume of VOLUMES) docker(["volume", "rm", `${project()}_${volume}`]);
  const kept = Object.entries(process.env).filter(([name]) => SETTINGS.test(name));
  for (const [name] of kept) Reflect.deleteProperty(process.env, name);
  return () => {
    for (const [name, value] of kept) process.env[name] = value;
  };
}

export function restoreTheBackup(): void {
  onVolume(COMMANDS.listAlone);
  composeInStack(["up", "--detach", "--wait", "--wait-timeout", "300", "postgres"]);
  guide(COMMANDS.checkCopy);
  guide(COMMANDS.checkList);
  guide(COMMANDS.checkRemove);
  guide(COMMANDS.copyIn);
  guide(COMMANDS.restore);
  guide(COMMANDS.removeDump);
  guide(COMMANDS.analyze);
  guide(COMMANDS.makeVolumes);
  onVolume(COMMANDS.putMedia);
  onVolume(COMMANDS.putLedger);
  guide(COMMANDS.migrate);
  const replayed = guide(COMMANDS.replay, true);
  if (replayed.status !== 0) throw new Error(`the restore command failed: ${replayed.stderr.trim()}`);
}

// A key ring without the saved id starts the same image with another active key and no `k1`, which compose cannot do
// to its own service, so the image runs by hand and depends on the worker's URL variable and the app's key variable names.
export function secretsCheck(ring: "saved" | "without-the-saved-id"): Ran {
  if (ring === "saved") return guide(COMMANDS.secretsCheck, true);
  const network = ["--network", `${project()}_default`];
  const keys = [
    "-e",
    "SHOUTORY_DATABASE_URL_WORKER",
    "-e",
    "SHOUTORY_ACTIVE_KEY_ID=k2",
    "-e",
    "SHOUTORY_KEK_K2",
  ];
  const run = spawnSync(
    "docker",
    ["run", "--rm", ...network, ...keys, process.env.SHOUTORY_IMAGE ?? "", "secrets", "check"],
    { encoding: "utf8", env: { ...process.env, SHOUTORY_KEK_K2: randomBytes(32).toString("base64") } },
  );
  return { status: run.status ?? 1, stdout: run.stdout, stderr: run.stderr };
}

// The server accepts each code once (the `used` map in totp.ts only knows the codes of its own process), and the first
// journey's second code is the next step's, so the last step the server saw can be one ahead of that journey's clock.
// A code is fresh once two whole steps have passed since the journey saved its session (or, for a member of its own,
// since the member's last code, the file `savedFile` names). The wait is a protocol fact, so it extends the running
// test's timeout by the time it sleeps. Timers can wake a few milliseconds early, while the clock is still in the
// previous step, so the wait ends only once the clock is a margin past the boundary.
export async function waitForFreshCode(savedFile: string = FOUNDER_STATE): Promise<void> {
  const savedAt = statSync(savedFile).mtimeMs;
  const fresh = (Math.floor(savedAt / STEP_MS) + 2) * STEP_MS + FRESH_MARGIN_MS;
  const waitMs = fresh - Date.now();
  if (waitMs <= 0) return;
  test.info().setTimeout(test.info().timeout + waitMs);
  while (Date.now() < fresh) await sleep(fresh - Date.now());
}

// The app alone, with what it depends on: the simulators keep running, or their control port would change and what was
// sent to them would be forgotten.
export function startApp(): void {
  composeInStack(["up", "--detach", "--wait", "--wait-timeout", "300", "shoutory"]);
}
