import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AdapterContext } from "@shoutory/provider-sdk/adapter";
import { listenLoopback } from "@shoutory/provider-sdk/loopback";
import { afterEach, describe, expect, it } from "vitest";
import { type Arming, DID, HANDLE, network, PDS } from "../test/support/network.js";
import { blueskyConformance } from "./conformance.js";
import { callbackOf, failureText, SignInError, signIn } from "./sign-in.js";

const scratch: string[] = [];
afterEach(() => {
  for (const folder of scratch.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const fileOfOwn = () => {
  const folder = mkdtempSync(join(tmpdir(), "bluesky-sign-in-"));
  scratch.push(folder);
  return join(folder, "bluesky.json");
};

type Answer = (callback: URL) => void;

// Starts a sign-in and hands back what a browser would: the address the authorization server sends it on to.
async function started(arming: Arming = {}, path = fileOfOwn()) {
  const { context, seen, sim } = await network(arming);
  const said: string[] = [];
  let show: (address: string) => void = () => undefined;
  const shown = new Promise<string>((resolve) => {
    show = resolve;
  });
  const say = (line: string) => {
    said.push(line);
    if (line.startsWith("https://")) show(line);
  };
  const done = signIn(context, { handle: HANDLE, credentialsPath: path, say });
  const address = new URL(await Promise.race([shown, done.then(() => "")]));
  const answered = await fetch(new URL(`${address.pathname}${address.search}`, sim.url), {
    redirect: "manual",
  });
  const callback = new URL(answered.headers.get("location") ?? "");
  return { done, callback, path, said, seen, sim };
}

const open = async (address: URL) => (await fetch(address)).text();

describe("signing in for a live Bluesky run", () => {
  it("writes the four fields the live run takes, and shows nothing secret", async () => {
    const { done, callback, path, said, seen, sim } = await started();
    expect(callback.hostname).toBe("127.0.0.1");
    expect((await fetch(new URL("/other", callback))).status).toBe(404);
    const page = await open(callback);
    await done;

    const file = JSON.parse(readFileSync(path, "utf8")) as Record<string, string>;
    expect(Object.keys(file).sort()).toEqual(["accessToken", "did", "dpopKey", "pdsHost"]);
    expect(file).toMatchObject({ did: DID, pdsHost: PDS });
    expect(blueskyConformance.liveAccounts(file).account.providerAccountId).toBe(DID);
    expect(statSync(path).mode & 0o777).toBe(process.platform === "win32" ? 0o666 : 0o600);
    expect(said.join("\n")).toContain("30 minutes");

    const token = seen.find((one) => one.url.endsWith("/oauth/token"));
    const verifier = new URLSearchParams(token?.body).get("code_verifier") ?? "";
    const { d } = JSON.parse(file.dpopKey ?? "") as { d: string };
    const secrets = [...Object.values(sim.issuedTokens()), callback.searchParams.get("code"), verifier, d];
    for (const secret of secrets) {
      expect(secret).toBeTruthy();
      expect(`${page}\n${said.join("\n")}`).not.toContain(secret);
    }
    await expect(fetch(callback)).rejects.toThrow();
  });

  it.each<[string, Arming, Answer]>([
    ["another issuer", {}, (url) => url.searchParams.set("iss", "https://other.example")],
    [
      "an error answer",
      {},
      (url) => {
        url.searchParams.delete("code");
        url.searchParams.set("error", "access_denied");
      },
    ],
    ["a token for another account", { sub: "did:plc:bobbobbobbobbobbobbobbob" }, () => undefined],
  ])("writes no file after %s", async (_name, arming, change) => {
    const { done, callback, path } = await started(arming);
    change(callback);
    const refused = expect(done).rejects.toThrow(/sign-in/);
    await open(callback);
    await refused;
    expect(existsSync(path)).toBe(false);
  });

  it("gives up when no answer comes back", async () => {
    const { context } = await network();
    const input = { handle: HANDLE, credentialsPath: fileOfOwn(), say: () => undefined, timeoutMs: 20 };
    await expect(signIn(context, input)).rejects.toThrow(/in time/);
  });
});

// The token endpoint of a server that answers a token no request header can carry.
function answeringToken(context: AdapterContext, token: string): AdapterContext {
  const send: typeof fetch = async (input, init) => {
    const answer = await context.fetch(input, init);
    if (!String(input).endsWith("/oauth/token") || !answer.ok) return answer;
    const body = (await answer.json()) as Record<string, unknown>;
    return Response.json({ ...body, access_token: token });
  };
  return { ...context, fetch: send };
}

const everyText = (error: unknown): string =>
  error instanceof Error
    ? `${error.message}\n${String(error.stack)}\n${everyText(error.cause)}`
    : String(error);

describe("a failure of a sign-in", () => {
  it("refuses a token that holds a line break, and repeats it nowhere", async () => {
    const token = "broken-token-canary\n1";
    const { context, sim } = await network();
    const path = fileOfOwn();
    let show: (address: string) => void = () => undefined;
    const shown = new Promise<string>((resolve) => {
      show = resolve;
    });
    const say = (line: string) => void (line.startsWith("https://") && show(line));
    const done = signIn(answeringToken(context, token), { handle: HANDLE, credentialsPath: path, say });
    const failed = done.then(
      () => undefined,
      (error: unknown) => error,
    );
    const address = new URL(await shown);
    const answered = await fetch(new URL(`${address.pathname}${address.search}`, sim.url), {
      redirect: "manual",
    });
    await open(new URL(answered.headers.get("location") ?? ""));

    const error = await failed;
    expect(error).toBeInstanceOf(SignInError);
    expect(everyText(error)).not.toContain("broken-token-canary");
    expect(existsSync(path)).toBe(false);
  });

  it("is shown in a fixed sentence unless the sign-in worded it", () => {
    expect(failureText(new SignInError("the sign-in was not completed"))).toBe(
      "the sign-in was not completed",
    );
    expect(failureText(new TypeError("headers: secret-canary-1"))).not.toContain("secret-canary-1");
  });
});

describe("the callback a sign-in waits on", () => {
  const STATE = "state-of-this-sign-in";

  async function waiting(timeoutMs = 60_000) {
    const server = createServer();
    const port = await listenLoopback(server);
    const answered = callbackOf(server, STATE, timeoutMs);
    const call = (query: string, path = "/callback") => fetch(`http://127.0.0.1:${port}${path}?${query}`);
    return { server, answered, call };
  }

  it("answers a request with another state 404 and goes on waiting", async () => {
    const { server, answered, call } = await waiting();
    expect((await call("state=not-the-state&code=first")).status).toBe(404);
    expect((await call("code=none")).status).toBe(404);
    expect((await call(`state=${STATE}&code=second`)).status).toBe(200);
    expect((await answered).get("code")).toBe("second");
    expect(server.listening).toBe(false);
  });

  // A request and a response that stay open until the test says the response is over.
  function arriving(server: Server) {
    const status: number[] = [];
    const response = Object.assign(new EventEmitter(), {
      writeHead(code: number) {
        status.push(code);
        return this;
      },
      end() {
        return this;
      },
    });
    server.emit("request", { url: `/callback?state=${STATE}&code=c` }, response);
    return { status, response };
  }

  it("takes one answer: a second request of the same sign-in is 404", async () => {
    const { server, answered } = await waiting();
    const first = arriving(server);
    const second = arriving(server);
    expect([first.status, second.status]).toEqual([[200], [404]]);
    first.response.emit("close");
    await answered;
  });

  it("ends the wait when the browser leaves before the reply is finished", async () => {
    const { server, answered } = await waiting();
    arriving(server).response.emit("close");
    expect((await answered).get("code")).toBe("c");
    expect(server.listening).toBe(false);
  });

  it("closes the listener when no answer comes in time", async () => {
    const { server, answered } = await waiting(20);
    await expect(answered).rejects.toThrow(/in time/);
    expect(server.listening).toBe(false);
  });
});

describe("the credentials file a sign-in writes", () => {
  it("replaces one that an earlier sign-in wrote", async () => {
    const path = fileOfOwn();
    const earlier = { accessToken: "earlier-1", dpopKey: "{}", did: DID, pdsHost: PDS };
    writeFileSync(path, JSON.stringify(earlier));
    const { done, callback } = await started({}, path);
    await open(callback);
    await done;
    expect(readFileSync(path, "utf8")).not.toContain("earlier-1");
  });

  it.each(["not json", '{"botToken":"other-file-1"}'])("leaves another file alone: %s", async (content) => {
    const path = fileOfOwn();
    writeFileSync(path, content);
    const { context, seen } = await network();
    const input = { handle: HANDLE, credentialsPath: path, say: () => undefined };
    await expect(signIn(context, input)).rejects.toThrow(/not a Bluesky credentials file/);
    expect(seen).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe(content);
  });

  it("is refused inside the repository", () => {
    const root = fileURLToPath(new URL("../../../../", import.meta.url));
    const path = join(root, "bluesky-credentials.json");
    const args = ["--handle", HANDLE, "--credentials", path];
    const run = spawnSync(process.execPath, [join(root, "scripts/live-bluesky-sign-in.mjs"), ...args], {
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("--credentials must be outside the repository");
    expect(existsSync(path)).toBe(false);
  });
});
