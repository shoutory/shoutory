import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { CliError, EXIT } from "../errors.js";
import { lockDownFile, type System } from "../programs.js";

export interface Config {
  /** The file itself, past any link. */
  readonly target: string;
  /** What the file holds, byte for byte. */
  readonly bytes: Buffer | undefined;
  /** The same as text, without a byte-order mark. */
  readonly text: string | undefined;
  readonly mode: number;
}

const BOM = "\uFEFF";

function decoded(path: string, bytes: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    throw new CliError(EXIT.other, `${path} is not UTF-8 text, so it was left as it is`);
  }
}

const ifThere = <T>(found: Promise<T>): Promise<T | undefined> =>
  found.catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });

export async function readConfig(path: string): Promise<Config> {
  const target = await ifThere(realpath(path));
  if (target === undefined) {
    if ((await ifThere(lstat(path)))?.isSymbolicLink()) {
      throw new CliError(EXIT.other, `${path} is a link to a file that is not there`);
    }
    return { target: path, bytes: undefined, text: undefined, mode: 0o600 };
  }
  const mode = (await stat(target)).mode & 0o777;
  const bytes = await readFile(target);
  const text = decoded(path, bytes);
  return { target, bytes, text: text.startsWith(BOM) ? text.slice(1) : text, mode };
}

// The copy holds whatever secrets the client keeps there, so it is closed to others before it is filled.
async function backUp(system: System, { target, bytes, mode }: Config & { bytes: Buffer }): Promise<string> {
  const backup = `${target}.shoutory-backup`;
  await rm(backup, { force: true });
  await writeFile(backup, "", { mode, flag: "wx" });
  await chmod(backup, mode);
  if (system.platform === "win32") await lockDownFile(system, backup);
  await writeFile(backup, bytes);
  return backup;
}

/** Replaces the file in one step, unless someone changed it since it was read. Answers the backup's path. */
export async function writeConfig(system: System, config: Config, next: string): Promise<string | undefined> {
  const { target, bytes, mode } = config;
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const backup = bytes === undefined ? undefined : await backUp(system, { ...config, bytes });
  const temporary = `${target}.${randomUUID()}.tmp`;
  const mark = bytes?.toString("utf8").startsWith(BOM) ? BOM : "";
  try {
    await writeFile(temporary, `${mark}${next}`, { mode, flag: "wx" });
    await chmod(temporary, mode);
    const now = await ifThere(readFile(target));
    if (bytes === undefined ? now !== undefined : !now?.equals(bytes)) {
      throw new CliError(EXIT.other, `${target} changed while it was being edited; run the command again`);
    }
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
  return backup;
}
