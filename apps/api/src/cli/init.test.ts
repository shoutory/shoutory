import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "@shoutory/core/config";
import { afterEach, describe, expect, it } from "vitest";
import { initCommand } from "./init.js";

const ORIGIN = "https://shoutory.example.test";
const ROLES = ["owner", "app", "worker", "auth", "readonly"] as const;
const PLAIN = new Set(["SHOUTORY_PUBLIC_ORIGIN", "SHOUTORY_TRUSTED_PROXIES", "SHOUTORY_ACTIVE_KEY_ID"]);

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});

async function clone(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "shoutory-init-"));
  folders.push(root);
  await mkdir(join(root, "docker"));
  return root;
}

async function init(root: string, origin = ORIGIN) {
  const printed: string[] = [];
  const say = (line: string) => printed.push(line);
  const code = await initCommand(origin, root, { stdout: say, stderr: say });
  return { code, printed: printed.join("\n") };
}

const contents = (root: string, name: string) =>
  readFile(join(root, "docker", name), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });

const variables = (text: string) =>
  Object.fromEntries(
    text
      .split("\n")
      .filter((line) => line !== "" && !line.startsWith("#"))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );

async function written(root: string) {
  const env = await contents(root, ".env");
  const keys = await contents(root, "keys.env");
  return { ...variables(env ?? ""), ...variables(keys ?? "") };
}

const secretsOf = (all: Record<string, string>) =>
  Object.entries(all)
    .filter(([name]) => !PLAIN.has(name))
    .flatMap(([name, value]) => (name.includes("_URL_") ? [value, new URL(value).password] : [value]));

describe("shoutory init", () => {
  it("writes settings the application loads and every name compose requires", async () => {
    const root = await clone();
    expect((await init(root)).code).toBe(0);
    const all = await written(root);
    const compose = await readFile(
      fileURLToPath(new URL("../../../../docker/compose.yml", import.meta.url)),
      "utf8",
    );
    const required = [...compose.matchAll(/\$\{(\w+):\?/g)].map((found) => found[1] as string);
    expect(required.length).toBeGreaterThan(10);
    for (const name of required) expect(all[name], name).toBeTruthy();
    for (const role of ROLES.filter((one) => one !== "readonly")) {
      const url = new URL(all[`SHOUTORY_DATABASE_URL_${role.toUpperCase()}`] ?? "");
      expect([url.username, url.password, url.host, url.pathname]).toEqual([
        `shoutory_${role}`,
        all[`SHOUTORY_DATABASE_PASSWORD_${role.toUpperCase()}`],
        "postgres:5432",
        "/shoutory",
      ]);
    }
    expect(all.SHOUTORY_PUBLIC_ORIGIN).toBe(ORIGIN);
    expect(() => parseEnv(all)).not.toThrow();
  });

  it("names the trusted proxies variable", async () => {
    const root = await clone();
    await init(root);
    expect(await contents(root, ".env")).toContain("SHOUTORY_TRUSTED_PROXIES=");
  });

  it("makes different values on every run", async () => {
    const [first, second] = [await clone(), await clone()];
    await init(first);
    await init(second);
    const [one, two] = [secretsOf(await written(first)), secretsOf(await written(second))];
    expect(one.length).toBeGreaterThan(8);
    expect(new Set([...one, ...two]).size).toBe(new Set(one).size * 2);
  });

  it("prints no secret", async () => {
    const root = await clone();
    const { printed } = await init(root);
    const secrets = secretsOf(await written(root));
    expect(secrets.length).toBeGreaterThan(8);
    for (const secret of secrets) expect(printed).not.toContain(secret);
  });

  it("lets only the owner read the files, where the system has file modes", async () => {
    const root = await clone();
    await init(root);
    for (const name of [".env", "keys.env"]) {
      const { mode } = await stat(join(root, "docker", name));
      expect(process.platform === "win32" ? 0 : mode & 0o077, name).toBe(0);
    }
  });
});

describe("shoutory init refuses", () => {
  it.each([
    [".env", "keys.env"],
    ["keys.env", ".env"],
  ])("with %s present changes nothing and writes no %s", async (present, absent) => {
    const root = await clone();
    await writeFile(join(root, "docker", present), "KEPT=as-it-was\n");
    const { code, printed } = await init(root);
    expect(code).toBe(1);
    expect(printed).toContain(present);
    expect(await contents(root, present)).toBe("KEPT=as-it-was\n");
    expect(await contents(root, absent)).toBeNull();
  });

  it.each([
    "not-an-origin",
    "ftp://shoutory.example.test",
    "https://shoutory.example.test/app",
    "https://shoutory.example.test\nSHOUTORY_ROLE=api",
  ])("refuses the origin %j and writes nothing", async (origin) => {
    const root = await clone();
    expect((await init(root, origin)).code).not.toBe(0);
    expect(await contents(root, ".env")).toBeNull();
    expect(await contents(root, "keys.env")).toBeNull();
  });
});
