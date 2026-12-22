import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeTransport, json, removeDirectory, temporaryDirectory } from "../../test/support/fakes.js";
import { printsBoth } from "../../test/support/signed-in.js";
import { server, signInServer, terminal, workspace } from "../../test/support/terminal.js";
import { type Credential, credentialPath, readCredential, saveCredential } from "../auth/store.js";
import { runCli } from "../cli.js";

vi.mock("node:fs/promises", { spy: true });

const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");

let home = "";
beforeEach(async () => {
  home = await temporaryDirectory();
});
afterEach(async () => {
  vi.mocked(readFile).mockReset();
  vi.mocked(writeFile).mockReset();
  vi.mocked(rm).mockReset();
  await removeDirectory(home);
});

const DEFAULT_SCOPES = [
  "offline_access",
  "posts:read",
  "posts:create",
  "posts:schedule",
  "drafts:create",
  "channels:read",
  "media:read",
];

describe("a sign-in with a key", () => {
  it("is not read from a terminal, where it would show as it is typed", async () => {
    let reads = 0;
    const { deps, written } = terminal(home, {
      stdinIsTerminal: true,
      stdin: () => {
        reads += 1;
        return Promise.resolve("shy_canary1");
      },
    });
    await expect(runCli(["login", "--server", server, "--key"], deps)).resolves.toBe(2);
    expect(written.stderr).toContain(`| shoutory-cli login --server ${server} --key`);
    expect(reads).toBe(0);
  });
});

describe("a sign-in printed as JSON", () => {
  it("carries no token or device code", async () => {
    const { deps, written } = terminal(home, { transport: signInServer().transport });
    await expect(runCli(["login", "--server", server, "--json"], deps)).resolves.toBe(0);
    expect(JSON.parse(written.stdout)).toMatchObject({ server });
    expect(written.both).not.toMatch(/tok-canary1|ref-canary1|devcode-1/);
  });
});

const old = {
  server: "https://old.example.test",
  kind: "oauth",
  clientId: "shoutory-cli",
  accessToken: "tok-old",
  refreshToken: "ref-old",
  expiresAt: 0,
} as const;

/** Signs in over an earlier sign-in, keeping what was stored at the moment anything was revoked. */
async function signInOver(earlier: Credential, revocation: () => Response = () => json({})) {
  const granting = signInServer();
  const revoked: { url: string; token: string | null; stored: string }[] = [];
  const transport: typeof fetch = async (input, init) => {
    const url = String(input);
    if (!url.endsWith("/oauth2/revoke")) return granting.transport(input, init);
    const stored = await readFile(credentialPath(deps), "utf8");
    revoked.push({ url, token: new URLSearchParams(String(init?.body)).get("token"), stored });
    return revocation();
  };
  const { deps, written } = terminal(home, { transport });
  await saveCredential(deps, earlier);
  await writeFile(`${credentialPath(deps)}.0a1b.tmp`, "ref-old");
  const exit = await runCli(["login", "--server", server], deps);
  const left = await readdir(dirname(credentialPath(deps)));
  return { exit, revoked, written, left, now: await readCredential(deps) };
}

describe("signing in again", () => {
  it("saves the new sign-in, then revokes the old one once at its own server", async () => {
    const run = await signInOver(old);
    expect(run.exit).toBe(0);
    expect(run.revoked).toMatchObject([{ url: `${old.server}/api/auth/oauth2/revoke`, token: "ref-old" }]);
    expect(run.revoked[0]?.stored).toContain("ref-canary1");
    expect(run.left).toEqual(["credentials.json"]);
  });

  it("keeps the new sign-in when its lock cannot be removed afterwards", async () => {
    vi.mocked(rm).mockImplementation(async (path, options) => {
      if (String(path).endsWith(".lock")) throw Object.assign(new Error("in use"), { code: "EBUSY" });
      await real.rm(path, options);
    });
    const run = await signInOver(old);
    expect(run.revoked.map((sent) => sent.token)).toEqual(["ref-old"]);
    expect(run.now).toMatchObject({ refreshToken: "ref-canary1" });
  });

  it("says nothing when the old sign-in cannot be revoked", async () => {
    const run = await signInOver(old, () => json({}, 500));
    expect(run.exit).toBe(0);
    expect(run.now).toMatchObject({ refreshToken: "ref-canary1" });
    expect(run.written.stderr).not.toMatch(/revoke|Connected apps/);
  });

  it.each([
    ["may already have been sent", { ...old, spent: true }],
    ["was a key", { server, kind: "key", key: "shy_canary1" } as const],
  ])("revokes nothing when the old sign-in %s", async (_name, earlier) => {
    const run = await signInOver(earlier);
    expect(run.exit).toBe(0);
    expect(run.revoked).toEqual([]);
  });
});

describe("the access a sign-in asks for", () => {
  it.each([
    ["without --allow-delete", [], DEFAULT_SCOPES],
    ["with --allow-delete", ["--allow-delete"], [...DEFAULT_SCOPES, "posts:delete"]],
  ])("%s", async (_name, flags, scopes) => {
    const { transport, requests } = signInServer();
    const { deps } = terminal(home, { transport });
    await expect(runCli(["login", "--server", server, ...flags], deps)).resolves.toBe(0);
    const asked = requests.find((sent) => sent.url.endsWith("/device/code"));
    const form = new URLSearchParams(asked?.body);
    expect(form.get("scope")?.split(" ")).toEqual(scopes);
    expect(form.get("resource")).toBe(`${server}/api/v1`);
    expect(form.get("client_id")).toBe("shoutory-cli");
  });
});

describe("the code the person types", () => {
  it.each([
    ["in two groups of four, as the page shows it", "BCDFGHJK", "BCDF-GHJK"],
    ["as it came when it has its hyphen", "BCDF-GHJK", "BCDF-GHJK"],
    ["as it came when it has another length", "BCDFGH", "BCDFGH"],
  ])("is printed %s", async (_name, sent, shown) => {
    const { deps, written } = terminal(home, { transport: signInServer([], sent).transport });
    await expect(runCli(["login", "--server", server], deps)).resolves.toBe(0);
    expect(written.stdout).toContain(`Your code: ${shown}\n`);
  });
});

const OFF = "this server does not take command line sign-ins";
const signIn = ["login", "--server", server];

/** Runs a command against a server whose one sign-in route refuses, in the words of RFC 6749 5.2. */
async function refusedAt(path: string, argv: readonly string[], description: string) {
  const granting = signInServer();
  const transport: typeof fetch = async (input, init) =>
    String(input).endsWith(path)
      ? json({ error: "invalid_client", error_description: description }, 400)
      : granting.transport(input, init);
  const { deps, written } = terminal(home, { transport });
  // An expired token makes whoami renew it first.
  const stored = { ...old, server, refreshToken: "ref-canary1", expiresAt: argv[0] === "whoami" ? 0 : 9e6 };
  if (argv !== signIn) await saveCredential(deps, stored);
  const exit = await runCli(argv, deps);
  return { exit, said: written.both };
}

describe("a refusal from a sign-in route", () => {
  it.each([
    ["asking for a code", "/device/code", signIn, 6, []],
    ["waiting for the approval", "/oauth2/token", signIn, 3, ["devcode-1"]],
    ["renewing the sign-in", "/oauth2/token", ["whoami"], 3, ["ref-canary1"]],
    ["ending the sign-in", "/oauth2/revoke", ["logout"], 0, ["ref-canary1"]],
  ])("is printed with what to know, when %s", async (_name, path, argv, code, secrets) => {
    const told = ["client is disabled\u202e", ...secrets].join(" ");
    const { exit, said } = await refusedAt(path, argv, told);
    expect(exit).toBe(code);
    expect(said).toContain("error: invalid_client\n");
    expect(said).toContain("client is disabled");
    expect(said).toContain(OFF);
    expect(said).not.toContain("\u202e");
    for (const secret of secrets) expect(said).not.toContain(secret);
  });
});

const oauth: Credential = {
  server,
  kind: "oauth",
  clientId: "shoutory-cli",
  accessToken: "tok-canary1",
  refreshToken: "ref-canary1",
  expiresAt: 9_000_000,
};

async function logout(credential: Credential | undefined, answer: () => Response) {
  let onDisk = "";
  const { transport, requests } = fakeTransport(async () => {
    onDisk = await readFile(credentialPath(deps), "utf8");
    return answer();
  });
  const { deps, written } = terminal(home, { transport });
  if (credential) await saveCredential(deps, credential);
  const exit = await runCli(["logout"], deps);
  const left = await readCredential(deps);
  return { exit, left, requests, written, onDisk: () => onDisk };
}

const accepted = () => json({});
const unreachable = (): Response => {
  throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
};

describe("logout", () => {
  it("revokes the refresh token once, marked as spent first, then removes the file", async () => {
    const { exit, left, requests, onDisk, written } = await logout(oauth, accepted);
    expect(exit).toBe(0);
    expect(requests.map((sent) => sent.url)).toEqual([`${server}/api/auth/oauth2/revoke`]);
    expect(new URLSearchParams(requests[0]?.body).get("token")).toBe("ref-canary1");
    expect(JSON.parse(onDisk())).toMatchObject({ spent: true });
    expect(left).toBeUndefined();
    expect(written.both).not.toContain("canary");
  });

  it.each([
    ["the server cannot be reached", oauth, unreachable, 1],
    ["the server refuses", oauth, () => json({}, 500), 1],
    ["the token may already have been sent", { ...oauth, spent: true }, accepted, 0],
  ])(
    "still removes the file and says the access is listed when %s",
    async (_n, credential, answer, sends) => {
      const { exit, left, requests, written } = await logout(credential, answer);
      expect(exit).toBe(0);
      expect(requests).toHaveLength(sends);
      expect(left).toBeUndefined();
      expect(written.stdout).toContain("Connected apps");
    },
  );

  it("removes a stored API key and says the key stays live", async () => {
    const { exit, left, requests, written } = await logout(
      { server, kind: "key", key: "shy_canary1" },
      accepted,
    );
    expect(exit).toBe(0);
    expect(requests).toEqual([]);
    expect(left).toBeUndefined();
    expect(written.stdout).toContain("stays live");
    expect(written.both).not.toContain("canary");
  });

  it("says so when nobody is signed in", async () => {
    const { exit, requests, written } = await logout(undefined, accepted);
    expect(exit).toBe(0);
    expect(requests).toEqual([]);
    expect(written.stdout).toContain("not signed in");
  });
});

const fault = (code: string) => Object.assign(new Error(code), { code });

/** The command after `break_` has made the stored sign-in's folder fail in some way. */
async function logoutOf(break_: (file: string) => Promise<void> | void) {
  const { transport, requests } = fakeTransport(accepted);
  const { deps, written } = terminal(home, { transport });
  await saveCredential(deps, oauth);
  const file = credentialPath(deps);
  await break_(file);
  const exit = await runCli(["logout"], deps);
  return { exit, file, requests, written };
}

describe("logout with a store that does not work", () => {
  it.each([
    ["is not a sign-in", (file: string) => writeFile(file, "tok-canary1")],
    [
      "cannot be opened",
      (file: string) => {
        vi.mocked(readFile).mockImplementation(async (path, options) => {
          if (path === file) throw fault("EACCES");
          return real.readFile(path, options);
        });
      },
    ],
    [
      "cannot be written",
      () => {
        vi.mocked(writeFile).mockImplementation(async (path, data, options) => {
          if (String(path).endsWith(".tmp")) throw fault("ENOSPC");
          return real.writeFile(path, data, options);
        });
      },
    ],
  ])("removes the file, sends nothing and says the access is listed when it %s", async (_name, break_) => {
    const { exit, file, requests, written } = await logoutOf(break_);
    expect(exit).toBe(0);
    expect(requests).toEqual([]);
    await expect(real.stat(file)).rejects.toThrow("ENOENT");
    expect(written.stdout).toContain("Connected apps");
    expect(written.both).not.toContain("canary");
  });

  it("names the file when it cannot be removed either", async () => {
    const { exit, file, written } = await logoutOf((stuck) => {
      vi.mocked(rm).mockImplementation(async (path, options) => {
        if (path === stuck) throw fault("EACCES");
        return real.rm(path, options);
      });
      return writeFile(stuck, "tok-canary1");
    });
    expect(exit).toBe(1);
    expect(written.stderr).toContain(file);
    expect(written.both).not.toContain("canary");
  });
});

describe("logout after a command was killed while saving", () => {
  it("removes the copy it left, and nothing else", async () => {
    let folder = "";
    await logoutOf(async (file) => {
      folder = dirname(file);
      await writeFile(`${file}.0a1b.tmp`, "ref-canary1");
      await writeFile(join(folder, "notes.tmp"), "keep");
    });
    await expect(readdir(folder)).resolves.toEqual(["notes.tmp"]);
  });
});

const nobody = { data: { principal: { kind: "api_key", name: null }, workspaces: [] } };

describe("a key that reaches no workspace", () => {
  it.each([
    ["whoami", ["whoami"]],
    ["login --key", ["login", "--server", server, "--key"]],
  ])("is said in plain words by %s, and is null as JSON", async (_name, argv) => {
    const { transport } = fakeTransport(() => json(nobody));
    const stdin = () => Promise.resolve("shy_canary1");
    const text = terminal(home, { transport, stdin });
    await saveCredential(text.deps, { server, kind: "key", key: "shy_canary1" });
    await expect(runCli(argv, text.deps)).resolves.toBe(0);
    expect(text.written.stdout).toContain("Signed in as an API key that reaches no workspace.");
    expect(text.written.stdout).not.toContain("null");
    const asJson = terminal(home, { transport, stdin });
    await expect(runCli([...argv, "--json"], asJson.deps)).resolves.toBe(0);
    expect(JSON.parse(asJson.written.stdout)).toMatchObject(nobody.data);
  });
});

describe("whoami", () => {
  it("prints who is signed in, the workspaces and where the sign-in is stored", async () => {
    const expected = ["Mona", "Canary", "credentials.json"];
    await printsBoth(home, ["whoami"], {}, { expected, ids: [workspace] });
  });
});
