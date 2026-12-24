import { randomBytes } from "node:crypto";
import { open, rm } from "node:fs/promises";
import { join } from "node:path";
import type { CliIo } from "./main.js";

// Characters a compose environment file takes as they are: nothing it would expand or cut.
const PLAIN_ORIGIN = /^https?:\/\/[A-Za-z0-9.:[\]_-]+$/;
const OWNER_ONLY = 0o600;

function originOf(value: string): string | null {
  if (/\s/.test(value) || !URL.canParse(value)) return null;
  const url = new URL(value);
  const bare = !url.username && !url.password && !url.search && !url.hash && url.pathname === "/";
  return bare && PLAIN_ORIGIN.test(url.origin) ? url.origin : null;
}

const password = () => randomBytes(24).toString("hex");
const secret = () => randomBytes(32).toString("base64url");

function settings(origin: string): string {
  const names = ["OWNER", "APP", "WORKER", "AUTH", "READONLY"] as const;
  const passwords = Object.fromEntries(names.map((name) => [name, password()]));
  const url = (name: (typeof names)[number]) =>
    `SHOUTORY_DATABASE_URL_${name}=postgres://shoutory_${name.toLowerCase()}:${passwords[name]}@postgres:5432/shoutory`;
  return [
    "# Settings and passwords of this Shoutory installation. Never share this file or commit it.",
    `SHOUTORY_PUBLIC_ORIGIN=${origin}`,
    "# Behind a reverse proxy, its address as the app sees it: without it every visitor counts as one address.",
    "SHOUTORY_TRUSTED_PROXIES=",
    `SHOUTORY_POSTGRES_PASSWORD=${password()}`,
    ...names.map((name) => `SHOUTORY_DATABASE_PASSWORD_${name}=${passwords[name]}`),
    url("OWNER"),
    url("APP"),
    url("WORKER"),
    url("AUTH"),
    `SHOUTORY_HMAC_PEPPER=${secret()}`,
    `SHOUTORY_SESSION_SECRET=${secret()}`,
    "",
  ].join("\n");
}

const keys = () =>
  [
    "# The keys that seal the stored secrets: without them those cannot be read, so keep a safe copy.",
    "# Never share this file or commit it.",
    "SHOUTORY_ACTIVE_KEY_ID=k1",
    `SHOUTORY_KEK_K1=${randomBytes(32).toString("base64")}`,
    "",
  ].join("\n");

// Each file is created new and owner-only. When one cannot be written, those this run made are removed, so that a
// second try starts clean; a file that was already there is never touched.
async function createAll(files: readonly (readonly [string, string])[]): Promise<void> {
  const made: string[] = [];
  try {
    for (const [path, body] of files) {
      const file = await open(path, "wx", OWNER_ONLY);
      made.push(path);
      try {
        await file.writeFile(body);
      } finally {
        await file.close();
      }
    }
  } catch (error) {
    for (const path of made) await rm(path, { force: true });
    throw error;
  }
}

export async function initCommand(value: string, folder: string, io: CliIo): Promise<number> {
  const origin = originOf(value);
  if (origin === null) {
    io.stderr("init takes the address people will open, such as https://social.example.com, with no path");
    return 1;
  }
  const env = join(folder, "docker", ".env");
  const keyFile = join(folder, "docker", "keys.env");
  try {
    await createAll([
      [env, settings(origin)],
      [keyFile, keys()],
    ]);
  } catch (error) {
    const { code, path } = error as NodeJS.ErrnoException;
    if (code !== "EEXIST") throw error;
    io.stderr(`${path} already exists; nothing was written`);
    return 1;
  }
  io.stdout(`wrote ${env}`);
  io.stdout(`wrote ${keyFile}`);
  // The lines differ for an image built here and for a released one, so the quick start says them.
  io.stdout(
    "next: the lines after init in the README's quick start: start the server, then open an admin link",
  );
  return 0;
}
