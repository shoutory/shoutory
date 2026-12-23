import { chmod, readFile, stat, writeFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fakeSession,
  fakeTransport,
  json,
  removeDirectory,
  temporaryDirectory,
} from "../../test/support/fakes.js";
import { terminal } from "../../test/support/terminal.js";
import { runCli } from "../cli.js";
import { REQUEST_TIMEOUT_MS } from "../http.js";
import { currentSignIn, type Session, withRefreshLock } from "./refresh.js";
import { credentialPath, readCredential, saveCredential } from "./store.js";

vi.mock("node:fs/promises", { spy: true });

const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");

const currentToken = async (session: Session) => (await currentSignIn(session)).token;

let home = "";

beforeEach(async () => {
  home = await temporaryDirectory();
});
afterEach(async () => {
  vi.mocked(chmod).mockReset();
  await removeDirectory(home);
});

const expired = {
  server: "https://example.test",
  kind: "oauth",
  clientId: "shoutory-cli",
  accessToken: "tok-old",
  refreshToken: "ref-old",
  expiresAt: 0,
} as const;

const fresh = (n: number) =>
  json({ access_token: `tok-new${n}`, refresh_token: `ref-new${n}`, expires_in: 900 });

async function signedIn(overrides: Partial<Session>): Promise<Session> {
  const session = fakeSession(home, overrides);
  await saveCredential(session, expired);
  return session;
}

/**
 * Waits for two commands that race for the lock. No time passes in a wait here, so from the third one on the loser
 * waits for the other command to end, and does not use up its counted waits while the winner writes its files.
 */
function untilOneEnds(onThirdWait: () => void = () => undefined) {
  const ended = Promise.withResolvers<void>();
  let waits = 0;
  const sleep = async () => {
    waits += 1;
    if (waits < 3) return new Promise<void>((resolve) => setImmediate(resolve));
    onThirdWait();
    await ended.promise;
  };
  const watched = <T>(command: Promise<T>) => command.finally(() => ended.resolve());
  return { sleep, watched };
}

describe("two commands that find the access token run out", () => {
  it("send one refresh and both use its answer", async () => {
    const gate = Promise.withResolvers<void>();
    let sends = 0;
    const { transport, requests } = fakeTransport(async () => {
      sends += 1;
      if (sends > 1) gate.resolve();
      await gate.promise;
      return fresh(sends);
    });
    // Either command may win the lock. The winner's request is answered once the loser is waiting.
    const { sleep, watched } = untilOneEnds(() => gate.resolve());
    const first = await signedIn({ transport, sleep });
    const second = fakeSession(home, { transport, sleep });
    const tokens = await Promise.all([first, second].map((session) => watched(currentToken(session))));
    expect(requests).toHaveLength(1);
    expect(tokens).toEqual(["tok-new1", "tok-new1"]);
  });

  it("hand out the token with the server that issued it", async () => {
    const session = await signedIn({ transport: fakeTransport(() => fresh(1)).transport });
    const signIn = { server: expired.server, token: "tok-new1" };
    await expect(currentSignIn(session)).resolves.toEqual(signIn);
    await expect(currentSignIn(session)).resolves.toEqual(signIn);
  });

  it("keep the new refresh token, and the next run spends that one", async () => {
    let sends = 0;
    const { transport, requests } = fakeTransport(() => fresh(++sends));
    const session = await signedIn({ transport });
    await currentToken(session);
    await expect(readCredential(session)).resolves.toMatchObject({ refreshToken: "ref-new1" });
    await session.sleep(3_600_000);
    await expect(currentToken(session)).resolves.toBe("tok-new2");
    expect(new URLSearchParams(requests[1]?.body).get("refresh_token")).toBe("ref-new1");
  });
});

describe("a command killed while its refresh is in flight", () => {
  it("has already written the token as spent, and no later command sends it", async () => {
    let onDisk = "";
    const { transport, requests } = fakeTransport(async () => {
      onDisk ||= await readFile(credentialPath(session), "utf8");
      return fresh(1);
    });
    const session = await signedIn({ transport });
    await currentToken(session);
    expect(JSON.parse(onDisk)).toMatchObject({ refreshToken: "ref-old", spent: true });
    await writeFile(credentialPath(session), onDisk);
    await expect(currentToken(session)).rejects.toThrow(/sign in again/);
    expect(requests).toHaveLength(1);
  });
});

describe("a lock left behind", () => {
  const later = () => fakeSession(home).now() + 600_000;

  it("is taken over once by two commands that both find it stale", async () => {
    const { transport, requests } = fakeTransport(async () => {
      for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
      return fresh(1);
    });
    const holder = await signedIn({ transport });
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holding = withRefreshLock(holder, async () => {
      held.resolve();
      await release.promise;
    });
    await held.promise;
    const time = later();
    const { sleep, watched } = untilOneEnds();
    const waiter = () => fakeSession(home, { transport, sleep, now: () => time });
    const tokens = await Promise.all([waiter(), waiter()].map((session) => watched(currentToken(session))));
    release.resolve();
    await holding;
    expect(requests).toHaveLength(1);
    expect(tokens).toEqual(["tok-new1", "tok-new1"]);
  });

  it("is not removed by its old holder once another command owns it", async () => {
    const lock = `${credentialPath(fakeSession(home))}.lock`;
    const first = await signedIn({});
    const second = fakeSession(home, { now: later });
    const hold = async (session: Session) => {
      const held = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const done = withRefreshLock(session, async () => {
        held.resolve();
        await release.promise;
      });
      await held.promise;
      return async () => {
        release.resolve();
        await done;
      };
    };
    const endFirst = await hold(first);
    const endSecond = await hold(second);
    await endFirst();
    await expect(stat(lock)).resolves.toBeDefined();
    await endSecond();
    await expect(stat(lock)).rejects.toThrow(/ENOENT/);
  });
});

describe("the lock around a refresh", () => {
  it.each([
    { taken: "just now", outcome: "waits for its holder", age: 0, takenOver: false },
    {
      taken: "as long ago as one request may last",
      outcome: "still waits for its holder",
      age: REQUEST_TIMEOUT_MS,
      takenOver: false,
    },
    { taken: "ten minutes ago", outcome: "takes it over", age: 600_000, takenOver: true },
  ])("$outcome when it was taken $taken", async ({ age, takenOver }) => {
    const { transport, requests } = fakeTransport(() => fresh(1));
    const holder = await signedIn({ transport });
    const time = holder.now() + age;
    let waits = 0;
    const release = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const holding = withRefreshLock(holder, async () => {
      held.resolve();
      await release.promise;
    });
    await held.promise;
    const other = fakeSession(home, {
      transport,
      now: () => time,
      sleep: async () => {
        waits += 1;
        // The holder ends after a few waits; the clock stands still so the lock does not age.
        if (waits === 3) {
          await saveCredential(holder, { ...expired, accessToken: "tok-held", expiresAt: time + 900_000 });
          release.resolve();
        }
        await new Promise((resolve) => setImmediate(resolve));
      },
    });
    const token = await currentToken(other);
    release.resolve();
    await holding;
    expect(token).toBe(takenOver ? "tok-new1" : "tok-held");
    expect(requests).toHaveLength(takenOver ? 1 : 0);
    expect(waits >= 3).toBe(!takenOver);
  });
});

describe("a refresh that did not come back with tokens", () => {
  const failing = async (failure: () => Response) => {
    let sends = 0;
    const { transport, requests } = fakeTransport(() => (++sends === 1 ? failure() : fresh(1)));
    const session = await signedIn({ transport });
    await expect(currentToken(session)).rejects.toThrow();
    return { session, requests };
  };
  const lost = (): Response => {
    throw new TypeError("fetch failed", { cause: { code: "UND_ERR_SOCKET" } });
  };
  const notConnected = (): Response => {
    throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
  };

  const fails = (cause: { code: string; syscall?: string }) => (): Response => {
    throw new TypeError("fetch failed", { cause });
  };

  it.each([
    ["the answer was lost", lost],
    ["the server failed", () => json({}, 500)],
    ["the network was lost while reading", fails({ code: "ENETUNREACH", syscall: "read" })],
    ["the host was lost with no system call named", fails({ code: "EHOSTUNREACH" })],
  ])("is never sent again when %s", async (_name, failure) => {
    const { session, requests } = await failing(failure);
    await expect(currentToken(session)).rejects.toThrow(/sign in again/);
    expect(requests).toHaveLength(1);
  });

  it.each([
    ["the server was not reached", notConnected],
    ["there is no route to the network", fails({ code: "ENETUNREACH", syscall: "connect" })],
    ["there is no route to the host", fails({ code: "EHOSTUNREACH", syscall: "connect" })],
    ["the certificate is out of date", fails({ code: "CERT_HAS_EXPIRED" })],
    ["the certificate signs itself", fails({ code: "DEPTH_ZERO_SELF_SIGNED_CERT" })],
    ["the certificate names another host", fails({ code: "ERR_TLS_CERT_ALTNAME_INVALID" })],
    ["the server asked to wait", () => json({}, 429)],
  ])("is sent again when %s", async (_name, failure) => {
    const { session, requests } = await failing(failure);
    await expect(currentToken(session)).resolves.toBe("tok-new1");
    expect(requests).toHaveLength(2);
  });

  it("removes the stored credential when the server refuses the token", async () => {
    const { session } = await failing(() => json({ error: "invalid_grant" }, 400));
    await expect(readCredential(session)).resolves.toBeUndefined();
  });
});

/** Holds the next save of the credential before it replaces the file, as a suspended computer would. */
function stallNextSave() {
  const stalled = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let armed = true;
  vi.mocked(chmod).mockImplementation(async (path, mode) => {
    if (armed && String(path).endsWith(".tmp")) {
      armed = false;
      stalled.resolve();
      await release.promise;
    }
    await real.chmod(path, mode);
  });
  return { stalled: stalled.promise, release: () => release.resolve() };
}

const muchLater = () => fakeSession(home).now() + 600_000;
const sentTokens = (requests: readonly { url: string; body: string }[]) =>
  requests.map((sent) => {
    const form = new URLSearchParams(sent.body);
    return `${new URL(sent.url).pathname.split("/").at(-1)} ${form.get("refresh_token") ?? form.get("token")}`;
  });
const newLogin = { ...expired, accessToken: "tok-login", refreshToken: "ref-login", expiresAt: 9_000_000 };

const signInAsAnother = async (transport: typeof fetch) => {
  const other = fakeSession(home, { transport, now: muchLater });
  await withRefreshLock(other, () => saveCredential(other, newLogin));
};

describe("a command that stalls while another takes its lock over", () => {
  it("before its marker is written, sends nothing the other has already sent", async () => {
    let sends = 0;
    const { transport, requests } = fakeTransport(() => fresh(++sends));
    const first = await signedIn({ transport });
    const stall = stallNextSave();
    const stalled = currentToken(first);
    await stall.stalled;
    await currentToken(fakeSession(home, { transport, now: muchLater }));
    stall.release();
    await expect(stalled).resolves.toBe("tok-new1");
    expect(sentTokens(requests)).toEqual(["token ref-old"]);
    await expect(readCredential(first)).resolves.toMatchObject({ refreshToken: "ref-new1" });
  });

  it.each([
    ["new tokens", () => fresh(1)],
    ["a wait", () => json({}, 429)],
    ["a refusal", () => json({ error: "invalid_grant" }, 400)],
  ])("after sending, leaves a newer sign-in alone when the answer is %s", async (_name, answer) => {
    const sent = Promise.withResolvers<void>();
    const arrive = Promise.withResolvers<void>();
    const { transport } = fakeTransport(async () => {
      sent.resolve();
      await arrive.promise;
      return answer();
    });
    const first = await signedIn({ transport });
    const waiting = currentToken(first).catch(() => undefined);
    await sent.promise;
    await signInAsAnother(transport);
    arrive.resolve();
    await waiting;
    await expect(readCredential(first)).resolves.toEqual(newLogin);
  });
});

describe("a command that stalls around a sign-out", () => {
  it("does not undo a sign-out made while it waited for the answer", async () => {
    const sent = Promise.withResolvers<void>();
    const arrive = Promise.withResolvers<void>();
    const { transport } = fakeTransport(async () => {
      sent.resolve();
      await arrive.promise;
      return fresh(1);
    });
    const first = await signedIn({ transport });
    const waiting = currentToken(first).catch((error: Error) => error.message);
    await sent.promise;
    const { deps } = terminal(home, { transport, now: muchLater });
    await expect(runCli(["logout"], deps)).resolves.toBe(0);
    arrive.resolve();
    await expect(waiting).resolves.toMatch(/not signed in/);
    await expect(readCredential(first)).resolves.toBeUndefined();
  });

  it("keeps the renewed token when nothing but the lock changed", async () => {
    const holding = Promise.withResolvers<void>();
    const done = Promise.withResolvers<void>();
    let other: Promise<void> | undefined;
    const { transport } = fakeTransport(async () => {
      other = withRefreshLock(fakeSession(home, { now: muchLater }), async () => {
        holding.resolve();
        await done.promise;
      });
      await holding.promise;
      return fresh(1);
    });
    const first = await signedIn({ transport });
    await expect(currentToken(first)).resolves.toBe("tok-new1");
    await expect(readCredential(first)).resolves.toMatchObject({ refreshToken: "ref-new1" });
    done.resolve();
    await other;
  });
});

describe("a sign-out that stalls while another takes its lock over", () => {
  it("in logout, before its marker is written, revokes only the token that is now stored", async () => {
    const { transport, requests } = fakeTransport(({ url }) =>
      url.endsWith("/token") ? fresh(1) : json({}),
    );
    const { deps } = terminal(home, { transport });
    await saveCredential(deps, expired);
    const stall = stallNextSave();
    const stalled = runCli(["logout"], deps);
    await stall.stalled;
    await currentToken(fakeSession(home, { transport, now: muchLater }));
    stall.release();
    await expect(stalled).resolves.toBe(0);
    expect(sentTokens(requests)).toEqual(["token ref-old", "revoke ref-new1"]);
  });

  it("in logout, after revoking, keeps a sign-in made meanwhile", async () => {
    const sent = Promise.withResolvers<void>();
    const arrive = Promise.withResolvers<void>();
    const { transport } = fakeTransport(async () => {
      sent.resolve();
      await arrive.promise;
      return json({});
    });
    const { deps } = terminal(home, { transport });
    await saveCredential(deps, expired);
    const leaving = runCli(["logout"], deps);
    await sent.promise;
    await signInAsAnother(transport);
    arrive.resolve();
    await expect(leaving).resolves.toBe(0);
    await expect(readCredential(deps)).resolves.toEqual(newLogin);
  });
});

describe("renewing a sign-in on Windows", () => {
  it("starts no program: the folder was locked down when it was made", async () => {
    const started: string[] = [];
    const session = fakeSession(home, {
      platform: "win32",
      env: { APPDATA: home, SystemRoot: "C:\\Windows" },
      run: (file) => {
        started.push(file);
        return Promise.resolve({ code: 0, stdout: '"h\\u","S-1-5-21-1"\r\n' });
      },
      transport: fakeTransport(() => fresh(1)).transport,
    });
    await saveCredential(session, expired);
    started.length = 0;
    await currentToken(session);
    expect(started).toEqual([]);
  });
});
