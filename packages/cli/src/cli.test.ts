import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  everyFile,
  fakeTransport,
  json,
  removeDirectory,
  temporaryDirectory,
} from "../test/support/fakes.js";
import { me, server, signInServer, terminal as terminalIn, workspace } from "../test/support/terminal.js";
import { saveCredential } from "./auth/store.js";
import { type Deps, runCli } from "./cli.js";

let home = "";
beforeEach(async () => {
  home = await temporaryDirectory();
});
afterEach(() => removeDirectory(home));

const terminal = (overrides: Partial<Deps> = {}) => terminalIn(home, overrides);

describe("a command line that cannot be read", () => {
  it.each([
    [["login", "--key", "shy_canary1"]],
    [["login", "shy_canary1"]],
    [["login", "--key=shy_canary1"]],
    [["login", "--server", "https://x.test", "shy_canary1"]],
    [["login", "--shy_canary1"]],
    [["login", "--sever=shy_canary1"]],
    [["shy_canary1"]],
    [["logout", "shy_canary1"]],
    [["login", "--server", "shy_canary1"]],
    [["channels", "list", "--json=shy_canary1"]],
  ])("is a usage error that repeats no key: %j", async (argv) => {
    const { deps, written } = terminal();
    const exit = await runCli(argv, deps);
    expect(written.both).not.toContain("shy_canary1");
    expect(exit).toBe(2);
    expect(written.stderr).toContain("rotate this key");
  });

  it.each([
    [["login", "--server"], "usage: shoutory-cli login --server <url>"],
    [["channels", "list", "--workspace"], "usage: shoutory-cli channels list [--workspace <id>]"],
    [["posts", "status"], "usage: shoutory-cli posts status <post-id>"],
  ])("is a usage error showing the command's usage: %j", async (argv, usage) => {
    const { deps, written } = terminal();
    await expect(runCli(argv, deps)).resolves.toBe(2);
    expect(written.stderr).toContain(usage);
  });
});

describe("what the command line says to a person who is stuck", () => {
  it.each([[["posts", "schedule", "--help"]], [["login", "--help"]]])(
    "gives the command's usage and ends well: %j",
    async (argv) => {
      const { deps, written } = terminal();
      await expect(runCli(argv, deps)).resolves.toBe(0);
      expect(written.stdout).toContain(`usage: shoutory-cli ${argv.slice(0, -1).join(" ")}`);
    },
  );

  const list = ["channels", "list", "--workspace", workspace];

  it("says a malformed key on standard input is not an API key, and repeats none of it", async () => {
    const { deps, written } = terminal({ stdin: () => Promise.resolve("canary-key\n") });
    await expect(runCli(["login", "--server", server, "--key"], deps)).resolves.toBe(2);
    expect(written.stderr).toContain("not an API key");
    expect(written.both).not.toContain("canary-key");
  });

  it("says a malformed key in the environment is not an API key, naming the variable", async () => {
    const { deps, written } = terminal({ env: { SHOUTORY_API_KEY: "canary-key", SHOUTORY_SERVER: server } });
    await expect(runCli(list, deps)).resolves.toBe(2);
    expect(written.stderr).toMatch(/SHOUTORY_API_KEY.*not an API key/);
    expect(written.both).not.toContain("canary-key");
  });

  it("names the variable when the refused key came from it, and never says to sign in", async () => {
    const error = { code: "unauthorized", message: "refused", requestId: "req-1" };
    const { transport } = fakeTransport(() => json({ error }, 401));
    const env = { SHOUTORY_API_KEY: "shy_canary1", SHOUTORY_SERVER: server };
    const { deps, written } = terminal({ transport, env });
    await expect(runCli(list, deps)).resolves.toBe(3);
    expect(written.stderr).toContain("SHOUTORY_API_KEY");
    expect(written.stderr).not.toContain("shoutory-cli login");
  });
});

describe("signing in with a code", () => {
  const login = ["login", "--server", server];

  it("shows the code and the address and no token", async () => {
    const pending = () => json({ error: "authorization_pending" }, 400);
    const { transport } = signInServer([pending]);
    const { deps, written } = terminal({ transport });
    await expect(runCli(login, deps)).resolves.toBe(0);
    expect(written.both).toContain("BCDF-GHJK");
    expect(written.both).toContain(`${server}/device`);
    expect(written.both).not.toMatch(/devcode-1|tok-canary1|ref-canary1/);
  });

  it("prints the address before it opens the browser with it", async () => {
    const opened: { address: string | undefined; printedBefore: boolean }[] = [];
    const { transport } = signInServer();
    const { deps, written } = terminal({
      transport,
      run: (_file, args) => {
        const printedBefore = written.both.includes(`${server}/device`);
        opened.push({ address: args.at(-1), printedBefore });
        return Promise.resolve({ code: 0, stdout: "" });
      },
    });
    await expect(runCli(login, deps)).resolves.toBe(0);
    expect(opened).toEqual([{ address: `${server}/device`, printedBefore: true }]);
  });

  it("prints no device code that a refusal repeats", async () => {
    const refusal = () => json({ error: "access_denied", error_description: "no grant for devcode-1" }, 400);
    const { transport } = signInServer([refusal]);
    const { deps, written } = terminal({ transport });
    await expect(runCli(login, deps)).resolves.toBe(3);
    expect(written.both).not.toContain("devcode-1");
  });

  it("is given up and revoked on Windows when the file cannot be protected", async () => {
    const { transport, requests } = signInServer();
    const { deps } = terminal({
      transport,
      platform: "win32",
      env: { APPDATA: join(home, "appdata"), SystemRoot: "C:\\Windows" },
      run: (file) =>
        Promise.resolve({
          code: file.endsWith("icacls.exe") ? 1 : 0,
          stdout: '"host\\user","S-1-5-21-1"\r\n',
        }),
    });
    await expect(runCli(login, deps)).resolves.toBe(1);
    expect(requests.map((sent) => new URL(sent.url).pathname)).toContain("/api/auth/oauth2/revoke");
    await expect(everyFile(home)).resolves.not.toMatch(/tok-canary1|ref-canary1/);
  });
});

describe("after a sign-in with a code", () => {
  it("says who signed in and which workspaces the sign-in reaches", async () => {
    const { transport } = signInServer();
    const { deps, written } = terminal({ transport });
    await expect(runCli(["login", "--server", server], deps)).resolves.toBe(0);
    expect(written.stdout).toContain("Mona");
    expect(written.stdout).toContain("Canary");
    expect(written.stdout).toContain(workspace);
  });
});

describe("signing in with a key", () => {
  const login = ["login", "--server", server, "--key"];
  const stdin = () => Promise.resolve("shy_canary1\n");

  it("reads it from standard input, keeps it and prints none of it", async () => {
    const { transport, requests } = fakeTransport(() => json(me));
    const { deps, written } = terminal({ transport, stdin });
    await expect(runCli(login, deps)).resolves.toBe(0);
    expect(requests[0]?.headers.get("authorization")).toBe("Bearer shy_canary1");
    expect(written.both).not.toContain("shy_canary1");
    await expect(everyFile(home)).resolves.toContain("shy_canary1");
  });

  it("prints none of a refused key that the server repeats", async () => {
    const error = { code: "unauthorized", message: "bad key shy_canary1", requestId: "req-1" };
    const { transport } = fakeTransport(() => json({ error }, 401));
    const { deps, written } = terminal({ transport, stdin });
    await expect(runCli(login, deps)).resolves.toBe(3);
    expect(written.stderr).toContain("req-1");
    expect(written.both).not.toContain("shy_canary1");
  });
});

describe("a command the server refuses", () => {
  const ESC = String.fromCodePoint(0x1b);
  const credentials = [
    { server, kind: "key", key: "shy_canary1" },
    {
      server,
      kind: "oauth",
      clientId: "shoutory-cli",
      accessToken: "tok-canary1",
      refreshToken: "ref-canary1",
      expiresAt: 9_000_000,
    },
  ] as const;

  it.each(
    credentials.flatMap((credential) => [
      { credential, extra: [] as string[] },
      { credential, extra: ["--json"] },
    ]),
  )("shows the request id and no secret: $credential.kind $extra", async ({ credential, extra }) => {
    const secret = credential.kind === "key" ? credential.key : credential.accessToken;
    const message = `${ESC}[2Jdenied for ${secret}`;
    const { transport } = fakeTransport(() =>
      json({ error: { code: "forbidden", message, requestId: "req-1" } }, 403),
    );
    const { deps, written } = terminal({ transport });
    await saveCredential(deps, credential);
    const argv = ["channels", "list", "--workspace", workspace, ...extra];
    await expect(runCli(argv, deps)).resolves.toBe(4);
    expect(written.stderr).toContain("req-1");
    expect(written.both).not.toContain(secret);
    expect(written.both).not.toContain(ESC);
  });
});
