// Runs the README's quick start as written, then takes the admin link it prints, uses it and signs in. It needs Docker
// and ports 3000 and 5432 free, and refuses a checkout that already holds settings, which it would otherwise remove.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ORIGIN = "http://localhost:3000";
const SETTINGS = ["docker/.env", "docker/keys.env"];
// A compose project of its own, so that taking it down removes no volume of another installation on this machine.
const env = { ...process.env, COMPOSE_PROJECT_NAME: `shoutory-quick-${randomBytes(4).toString("hex")}` };
const STEP_TIMEOUT_MS = 20 * 60_000;

class QuickStartFailure extends Error {}

/** The lines of the first shell block under the heading, without the two that fetch this checkout. */
export function quickStartLines(readme) {
  const block = /^## Quick start$[\s\S]*?^```sh$\n([\s\S]*?)^```$/m.exec(
    readme.replaceAll("\r\n", "\n"),
  )?.[1];
  if (!block) throw new QuickStartFailure("the README has no quick start block");
  return block.split("\n").filter((line) => line !== "" && !/^(git clone|cd) /.test(line));
}

function shell(script) {
  const options = { cwd: root, env, encoding: "utf8", timeout: STEP_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 };
  const ran = spawnSync("bash", ["-euo", "pipefail", "-c", script], options);
  if (ran.status !== 0) {
    const tail = `${ran.stderr}`.trim().split("\n").slice(-12).join("\n");
    throw new QuickStartFailure(`the quick start stopped (exit ${ran.status}):\n${tail}`);
  }
  return ran.stdout;
}

async function post(path, body) {
  const headers = { "content-type": "application/json", origin: ORIGIN, "X-Shoutory-Client": "web" };
  const answer = await fetch(`${ORIGIN}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
  if (!answer.ok)
    throw new QuickStartFailure(`POST ${path} answered ${answer.status}: ${await answer.text()}`);
  return answer;
}

async function useLink(printed) {
  const link = printed.split("\n").find((line) => line.startsWith(`${ORIGIN}/auth/admin#`));
  if (!link) throw new QuickStartFailure("`admin link` printed no link");
  const account = {
    email: "quick-start@example.test",
    password: randomBytes(18).toString("base64url"),
  };
  const token = new URL(link.trim()).hash.slice(1);
  await post("/api/auth/admin-link", { token, name: "Quick start", ...account });
  const signedIn = await post("/api/auth/sign-in/email", account);
  if (signedIn.headers.getSetCookie().length === 0) throw new QuickStartFailure("the sign-in set no cookie");
}

async function main() {
  const present = SETTINGS.filter((path) => existsSync(join(root, path)));
  if (present.length > 0) {
    throw new QuickStartFailure(`${present.join(" and ")} already there; run this on a clean checkout`);
  }
  try {
    await useLink(shell(quickStartLines(readFileSync(join(root, "README.md"), "utf8")).join("\n")));
    console.log("the quick start ends at a signed-in admin");
  } finally {
    spawnSync("docker", ["compose", "-f", "docker/compose.yml", "down", "--volumes"], { cwd: root, env });
    for (const path of SETTINGS) rmSync(join(root, path), { force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    if (!(error instanceof QuickStartFailure)) throw error;
    console.error(error.message);
    process.exitCode = 1;
  });
}
