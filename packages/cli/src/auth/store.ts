import { randomUUID } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { CliError, EXIT } from "../errors.js";
import { lockDownDirectory, type System } from "../programs.js";

export interface Host extends System {
  readonly home: string;
}

const stored = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("oauth"),
    server: z.string(),
    clientId: z.string(),
    accessToken: z.string(),
    refreshToken: z.string(),
    expiresAt: z.number(),
    // Set before the refresh token is sent or revoked; a token that may have arrived is never sent twice.
    spent: z.boolean().optional(),
    // Which run marked it, so that run alone knows it has not sent it yet.
    spentBy: z.string().optional(),
  }),
  z.object({ kind: z.literal("key"), server: z.string(), key: z.string() }),
]);

export type Credential = z.infer<typeof stored>;

function configRoot(host: Host): string {
  if (host.platform === "win32") {
    const appData = host.env.APPDATA ?? "";
    if (!isAbsolute(appData)) throw new CliError(EXIT.other, "APPDATA does not name a folder");
    return appData;
  }
  const xdg = host.env.XDG_CONFIG_HOME ?? "";
  return isAbsolute(xdg) ? xdg : join(host.home, ".config");
}

export function credentialPath(host: Host): string {
  return join(configRoot(host), "shoutory", "credentials.json");
}

async function ownDirectory(host: Host): Promise<string> {
  const directory = dirname(credentialPath(host));
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  return directory;
}

/**
 * Makes the folder of the credential the person's own. A sign-in runs it before the first secret is written; on Windows
 * it starts programs, which is too slow for a renewal that holds the lock.
 */
export async function lockDownStore(host: Host): Promise<void> {
  const directory = await ownDirectory(host);
  if (host.platform === "win32") await lockDownDirectory(host, directory);
}

/** Replaces the stored sign-in, unless `onlyIf` says no at the last moment. */
export async function saveCredential(
  host: Host,
  credential: Credential,
  onlyIf: () => Promise<boolean> = () => Promise.resolve(true),
): Promise<boolean> {
  const file = credentialPath(host);
  await ownDirectory(host);
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(credential), { mode: 0o600, flag: "wx" });
    await chmod(temporary, 0o600);
    if (!(await onlyIf())) return false;
    await rename(temporary, file);
    return true;
  } finally {
    await rm(temporary, { force: true });
  }
}

function parsed(text: string): Credential {
  const unreadable = () =>
    new CliError(EXIT.signedOut, "the stored sign-in cannot be read; run shoutory-cli login again");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) throw unreadable();
    throw error;
  }
  const read = stored.safeParse(value);
  if (!read.success) throw unreadable();
  return read.data;
}

export async function removeCredential(host: Host): Promise<void> {
  await rm(credentialPath(host), { force: true });
}

/**
 * Removes the copies a killed command left half saved; they hold tokens. Only the holder of the lock runs it, so no
 * save is under way.
 */
export async function removeLeftovers(host: Host): Promise<void> {
  const file = credentialPath(host);
  const names = await readdir(dirname(file)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const left = names.filter((name) => name.startsWith(`${basename(file)}.`) && name.endsWith(".tmp"));
  await Promise.all(left.map((name) => rm(join(dirname(file), name), { force: true })));
}

export async function readCredential(host: Host): Promise<Credential | undefined> {
  const text = await readFile(credentialPath(host), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  return text === undefined ? undefined : parsed(text);
}
