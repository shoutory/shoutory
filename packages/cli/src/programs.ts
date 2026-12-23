import { execFile, spawn } from "node:child_process";
import { dirname, isAbsolute, win32 } from "node:path";
import { withoutKey } from "./auth/environment.js";
import { CliError, EXIT } from "./errors.js";

const ANSWER_TIMEOUT_MS = 30_000;

interface Outcome {
  readonly code: number;
  readonly stdout: string;
}

export type RunProgram = (
  file: string,
  args: readonly string[],
  options?: { readonly detached?: boolean },
) => Promise<Outcome>;

export interface System {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform: NodeJS.Platform;
  readonly run: RunProgram;
}

const started = (file: string, args: readonly string[]): Promise<Outcome> =>
  new Promise((resolve) => {
    const env = withoutKey(process.env);
    const options = { cwd: dirname(file), env, detached: true, stdio: "ignore", shell: false } as const;
    const child = spawn(file, args, options);
    child.once("error", () => resolve({ code: 1, stdout: "" }));
    child.once("spawn", () => {
      child.unref();
      resolve({ code: 0, stdout: "" });
    });
  });

const answered = (file: string, args: readonly string[]): Promise<Outcome> =>
  new Promise((resolve) => {
    const where = { cwd: dirname(file), env: withoutKey(process.env) };
    const options = { ...where, windowsHide: true, shell: false, timeout: ANSWER_TIMEOUT_MS };
    execFile(file, [...args], options, (error, stdout) => {
      const code = typeof error?.code === "number" ? error.code : 1;
      resolve({ code: error === null ? 0 : code, stdout });
    });
  });

// The folder the person stands in may be a cloned repository, so no program is looked up by name.
export const runProgram: RunProgram = async (file, args, options) => {
  if (!isAbsolute(file)) throw new Error("a program is started by its absolute path only");
  return options?.detached === true ? started(file, args) : answered(file, args);
};

function systemFile(env: System["env"], name: string): string {
  const root = env.SystemRoot ?? "";
  if (!/^[A-Za-z]:[\\/]/.test(root)) {
    throw new CliError(EXIT.other, "SystemRoot does not name a folder on a local drive");
  }
  return win32.join(root, "System32", name);
}

function opener(system: System, url: string): [string, string[]] {
  if (system.platform === "win32") {
    return [systemFile(system.env, "rundll32.exe"), ["url.dll,FileProtocolHandler", url]];
  }
  return [system.platform === "darwin" ? "/usr/bin/open" : "/usr/bin/xdg-open", [url]];
}

/** Asks the system to show a page; the caller has already printed the address. */
export async function openBrowser(system: System, url: string): Promise<void> {
  const [file, args] = opener(system, url);
  await system.run(file, args, { detached: true });
}

/** Leaves a Windows directory, with what is made in it, to the person's own account, or throws. */
export const lockDownDirectory = (system: System, directory: string): Promise<void> =>
  lockDown(system, directory, "(OI)(CI)F");

export const lockDownFile = (system: System, file: string): Promise<void> => lockDown(system, file, "F");

async function lockDown(system: System, path: string, rights: string): Promise<void> {
  const whoami = systemFile(system.env, "whoami.exe");
  const icacls = systemFile(system.env, "icacls.exe");
  const account = await system.run(whoami, ["/user", "/fo", "csv", "/nh"]);
  const sid = /"(S-1-[0-9-]+)"/.exec(account.stdout)?.[1];
  if (account.code !== 0 || sid === undefined) {
    throw new CliError(EXIT.other, "your Windows account could not be named, so nothing was stored");
  }
  // Removing inherited rights keeps a right granted on the folder itself, so those are reset first.
  for (const args of [["/reset"], ["/inheritance:r", "/grant:r", `*${sid}:${rights}`]]) {
    const done = await system.run(icacls, [path, ...args]);
    if (done.code !== 0) {
      throw new CliError(EXIT.other, `the permissions of ${path} could not be set, so nothing was stored`);
    }
  }
}
