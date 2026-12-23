import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  everyFile,
  fakeTransport,
  json,
  removeDirectory,
  temporaryDirectory,
} from "../../test/support/fakes.js";
import { runSignedIn } from "../../test/support/signed-in.js";
import { me, terminal, workspace } from "../../test/support/terminal.js";
import { saveCredential } from "../auth/store.js";
import { runCli } from "../cli.js";

let home = "";
beforeEach(async () => {
  home = await temporaryDirectory();
});
afterEach(() => removeDirectory(home));

const KEY = "shy_envkey1";
const none = () => json({ data: [], meta: { next_cursor: null } });
const channels = { [`GET /api/v1/workspaces/${workspace}/channels`]: none };
const named = (env: Record<string, string>) => ({ env: { XDG_CONFIG_HOME: `${home}/config`, ...env } });
const answering = () => fakeTransport((sent) => (sent.url.endsWith("/api/v1/me") ? json(me) : none()));

describe("S a key from the environment", () => {
  it("S is in no output, error or file", async () => {
    const overrides = named({ SHOUTORY_API_KEY: KEY, SHOUTORY_SERVER: "https://env.example.test" });
    const forms = [KEY, Buffer.from(KEY).toString("base64"), Buffer.from(KEY).toString("hex")];
    const refused = () =>
      json({ error: { code: "unauthorized", message: `Bad key ${forms.join(" ")}.` } }, 401);
    const good = await runSignedIn(home, ["channels", "list", "--json"], channels, overrides);
    const bad = await runSignedIn(home, ["channels", "list"], { "GET /api/v1/me": refused }, overrides);
    expect(good.requests[0]?.headers.get("authorization")).toBe(`Bearer ${KEY}`);
    const said = [good, bad].flatMap((run) => [run.written.stdout, run.written.stderr]).join("\n");
    const kept = [said, await everyFile(home)].join("\n");
    expect(forms.filter((form) => kept.includes(form))).toEqual([]);
  });

  it("S goes only to the server named with it, and none is stored", async () => {
    const { transport, requests } = answering();
    const env = { SHOUTORY_API_KEY: KEY, SHOUTORY_SERVER: "https://env.example.test" };
    const { deps } = terminal(home, { transport, ...named(env) });
    expect(await runCli(["channels", "list"], deps)).toBe(0);
    expect(new Set(requests.map((sent) => new URL(sent.url).origin))).toEqual(
      new Set(["https://env.example.test"]),
    );
    expect(await everyFile(home)).toBe("");
  });

  it("S a server named without a key never receives the stored one", async () => {
    const { transport, requests } = answering();
    const env = { SHOUTORY_SERVER: "https://other.example.test" };
    const { deps } = terminal(home, { transport, ...named(env) });
    await saveCredential(deps, { server: "https://example.test", kind: "key", key: "shy_canary1" });
    await runCli(["channels", "list"], deps);
    const elsewhere = requests.filter((sent) => sent.url.startsWith("https://other.example.test"));
    expect(elsewhere.filter((sent) => sent.headers.has("authorization"))).toEqual([]);
    expect(requests.filter((sent) => sent.url.startsWith("https://example.test"))).toEqual([]);
  });
});

describe("a key from the environment beside a stored sign-in", () => {
  it("wins over a stored sign-in and says so once, on standard error", async () => {
    const env = { SHOUTORY_API_KEY: KEY, SHOUTORY_SERVER: "https://env.example.test" };
    const run = await runSignedIn(home, ["channels", "list", "--json"], channels, named(env));
    expect(run.written.stderr).toBe("Using the key in SHOUTORY_API_KEY, not the stored sign-in.\n");
    expect(JSON.parse(run.written.stdout)).toBeTruthy();
  });

  it.each([
    ["whoami", "The key comes from SHOUTORY_API_KEY."],
    ["logout", "SHOUTORY_API_KEY is still set, and commands go on using it."],
  ])("is named by %s", async (command, words) => {
    const env = { SHOUTORY_API_KEY: KEY, SHOUTORY_SERVER: "https://env.example.test" };
    const run = await runSignedIn(home, [command], {}, named(env));
    expect([run.exit, run.written.stdout]).toEqual([0, expect.stringContaining(words)]);
  });

  it("takes the server from --server, and needs one of the two", async () => {
    const { transport, requests } = answering();
    const { deps, written } = terminal(home, { transport, ...named({ SHOUTORY_API_KEY: KEY }) });
    expect(await runCli(["channels", "list"], deps)).toBe(2);
    expect(written.stderr).toContain("SHOUTORY_SERVER");
    expect(requests).toEqual([]);
    expect(await runCli(["channels", "list", "--server", "https://flag.example.test"], deps)).toBe(0);
    expect(requests[0]?.url).toContain("https://flag.example.test/");
  });

  it("--server alone is refused, so a stored key goes to no other server", async () => {
    const { transport, requests } = answering();
    const { deps } = terminal(home, { transport, ...named({}) });
    await saveCredential(deps, { server: "https://example.test", kind: "key", key: "shy_canary1" });
    expect(await runCli(["channels", "list", "--server", "https://flag.example.test"], deps)).toBe(2);
    expect(requests).toEqual([]);
  });
});
