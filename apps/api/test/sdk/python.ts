import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("../../../..", import.meta.url));

/** The interpreter the step runs, after proof that it is there. */
export function python(): string {
  const command = process.env.SHOUTORY_PYTHON ?? "python";
  try {
    execFileSync(command, ["--version"], { stdio: "ignore" });
  } catch (error) {
    throw new Error(
      `the sdk step needs Python 3.11 or later: \`${command} --version\` failed. Install it or set SHOUTORY_PYTHON.`,
      { cause: error },
    );
  }
  return command;
}

export interface Ran {
  readonly exit: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Without blocking the event loop: the server these programs call runs in this process. */
export function run(command: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: root,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", ...env },
    });
    const out = { stdout: "", stderr: "" };
    child.stdout.on("data", (chunk) => {
      out.stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      out.stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (code) => resolve({ exit: code ?? -1, ...out }));
  });
}
