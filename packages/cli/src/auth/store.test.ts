import { chmod, mkdir, open, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { everyFile, fakeSession, removeDirectory, temporaryDirectory } from "../../test/support/fakes.js";
import type { RunProgram } from "../programs.js";
import { type Credential, credentialPath, lockDownStore, readCredential, saveCredential } from "./store.js";

vi.mock("node:fs/promises", { spy: true });

let home = "";

beforeEach(async () => {
  home = await temporaryDirectory();
  vi.clearAllMocks();
});
afterEach(() => removeDirectory(home));

const credential: Credential = {
  server: "https://example.test",
  kind: "oauth",
  clientId: "shoutory-cli",
  accessToken: "tok-canary1",
  refreshToken: "ref-canary1",
  expiresAt: 2_000_000,
};

const windows = (run: RunProgram) =>
  fakeSession(home, {
    platform: "win32",
    env: { APPDATA: join(home, "appdata"), SystemRoot: "C:\\Windows" },
    run,
  });

const sid = '"host\\user","S-1-5-21-1"\r\n';

/** Every permission bit pattern the store asked the file system for. */
const requestedModes = (): number[] =>
  [chmod, mkdir, open, writeFile]
    .flatMap((mocked) => vi.mocked(mocked).mock.calls as unknown as unknown[][])
    .flat()
    .map((argument) =>
      typeof argument === "object" ? (argument as { mode?: unknown } | null)?.mode : argument,
    )
    .filter((mode) => typeof mode === "number");

const permissions = async (file: string): Promise<number> => (await stat(file)).mode & 0o777;

describe("a config directory or file that already exists", () => {
  it.each([["directory"], ["file"]])("has its %s tightened before the secret is written", async (what) => {
    const session = fakeSession(home);
    const file = credentialPath(session);
    await mkdir(dirname(file), { recursive: true, mode: 0o777 });
    await chmod(dirname(file), 0o777);
    if (what === "file") {
      await writeFile(file, "{}", { mode: 0o666 });
      await chmod(file, 0o666);
    }
    vi.clearAllMocks();
    await saveCredential(session, credential);
    const { calls, invocationCallOrder } = vi.mocked(chmod).mock;
    const tightened = calls.findIndex(([path, mode]) => path === dirname(file) && mode === 0o700);
    expect(tightened).toBeGreaterThanOrEqual(0);
    const writes = [open, writeFile].flatMap((mocked) => vi.mocked(mocked).mock.invocationCallOrder);
    expect(invocationCallOrder[tightened]).toBeLessThan(Math.min(...writes));
    expect(requestedModes()).toContain(0o600);
    if (process.platform !== "win32") {
      await expect(permissions(file)).resolves.toBe(0o600);
      await expect(permissions(dirname(file))).resolves.toBe(0o700);
    }
  });
});

describe("the stored credential", () => {
  it("is read back as it was saved", async () => {
    const session = fakeSession(home);
    await saveCredential(session, credential);
    await expect(readCredential(session)).resolves.toEqual(credential);
  });

  it.each([
    ["linux", { XDG_CONFIG_HOME: "/xdg" }, ["/xdg", "shoutory", "credentials.json"]],
    ["linux", {}, ["/home/p", ".config", "shoutory", "credentials.json"]],
    ["darwin", {}, ["/home/p", ".config", "shoutory", "credentials.json"]],
    ["win32", { APPDATA: "/appdata" }, ["/appdata", "shoutory", "credentials.json"]],
  ] as const)("lives in the config directory on %s with %j", (platform, env, parts) => {
    const session = fakeSession("/home/p", { platform, env });
    expect(credentialPath(session)).toBe(join(...parts));
  });

  it("is created for its owner only", async () => {
    const session = fakeSession(home);
    await saveCredential(session, credential);
    expect(requestedModes()).toContain(0o700);
    expect(requestedModes()).toContain(0o600);
    // Windows reports no POSIX modes; there the requested ones above are all that can be seen.
    if (process.platform !== "win32") {
      const file = credentialPath(session);
      await expect(permissions(file)).resolves.toBe(0o600);
      await expect(permissions(dirname(file))).resolves.toBe(0o700);
    }
  });

  it("has its Windows directory locked down before any secret is written", async () => {
    const seen: { file: string; secretOnDisk: boolean }[] = [];
    const session = windows(async (file) => {
      seen.push({ file, secretOnDisk: (await everyFile(home)).includes("ref-canary1") });
      return { code: 0, stdout: sid };
    });
    await lockDownStore(session);
    await saveCredential(session, credential);
    const names = seen.map((call) => call.file.split("\\").at(-1));
    expect(names).toEqual(["whoami.exe", "icacls.exe", "icacls.exe"]);
    expect(seen.map((call) => call.secretOnDisk)).toEqual([false, false, false]);
  });

  it.each([
    ["the account cannot be named", "whoami.exe"],
    ["the permissions cannot be set", "icacls.exe"],
  ])("stops a sign-in on Windows before anything is written when %s", async (_name, failing) => {
    const session = windows((file) => Promise.resolve({ code: file.endsWith(failing) ? 1 : 0, stdout: sid }));
    await expect(lockDownStore(session)).rejects.toThrow();
    await expect(everyFile(home)).resolves.not.toContain("ref-canary1");
  });
});
