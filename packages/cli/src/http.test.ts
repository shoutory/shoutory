import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { fakeTransport, json, localServer } from "../test/support/fakes.js";
import { CliError } from "./errors.js";
import { answerOf, parseServerUrl, REQUEST_TIMEOUT_MS, send, sendWrite, systemTransport } from "./http.js";

describe("the server address", () => {
  it.each(["https://example.test", "http://localhost:3000", "http://127.0.0.1:3000", "http://[::1]:3000"])(
    "is accepted: %s",
    (address) => {
      expect(parseServerUrl(address).origin).toBe(address);
    },
  );

  it.each([
    "http://example.test",
    "http://localhost.example.test",
    "http://127.0.0.1.example.test",
    "ftp://example.test",
    "file:///etc/hosts",
    "https://someone:pass@example.test",
  ])("is refused: %s", (address) => {
    expect(() => parseServerUrl(address)).toThrow(/https/);
  });

  it("is refused when it is not an address, without repeating what was typed", () => {
    expect(() => parseServerUrl("shy_canary1")).toThrow(/https/);
    expect(() => parseServerUrl("shy_canary1")).not.toThrow(/shy_canary1/);
  });
});

describe("a request to the server", () => {
  it("does not follow a redirect to another host", async () => {
    const other = await localServer(200);
    const own = await localServer(302, { location: `${other.url}/taken` });
    try {
      const api = { server: new URL(own.url), transport: systemTransport, token: "tok-canary1" };
      await expect(send(api, { method: "GET", path: "/api/v1/me" })).rejects.toThrow();
      expect(other.received).toHaveLength(0);
    } finally {
      await Promise.all([own.close(), other.close()]);
    }
  });

  it("refuses an answer over the size limit before it has read all of it", async () => {
    const chunk = new Uint8Array(1024 * 1024);
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull: (controller) => (++pulled > 64 ? controller.close() : controller.enqueue(chunk)),
    });
    const { transport } = fakeTransport(() => new Response(body));
    const api = { server: new URL("https://example.test"), transport };
    await expect(send(api, { method: "GET", path: "/api/v1/me" })).rejects.toThrow(/too large/);
    expect(pulled).toBeLessThan(32);
  });

  it("gives up on an answer whose body never ends", async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200).write("{");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    // The real limit is half a minute; the signal is asked for it and given a short one.
    const short = AbortSignal.timeout(100);
    const limit = vi.spyOn(AbortSignal, "timeout").mockReturnValue(short);
    try {
      const api = { server: new URL(`http://127.0.0.1:${port}`), transport: systemTransport };
      await expect(send(api, { method: "GET", path: "/api/v1/me" })).rejects.toThrow(/timeout/i);
      expect(limit).toHaveBeenCalledWith(REQUEST_TIMEOUT_MS);
    } finally {
      limit.mockRestore();
      server.closeAllConnections();
      server.close();
    }
  });

  it.each(["https://other.example.test/x", "//other.example.test/x"])(
    "never takes the token to another origin: %s",
    async (path) => {
      const { transport, requests } = fakeTransport(() => json({}));
      const api = { server: new URL("https://example.test"), transport, token: "tok-canary1" };
      await expect(Promise.resolve().then(() => send(api, { method: "GET", path }))).rejects.toThrow(
        /origin/,
      );
      expect(requests).toHaveLength(0);
    },
  );
});

const schema = z.object({ data: z.object({ id: z.string() }) });

const failureOf = async (response: Response, secrets: readonly string[] = []) => {
  const error = await answerOf(response, schema, secrets).catch((failure: unknown) => failure);
  expect(error).toBeInstanceOf(CliError);
  return error as CliError;
};

describe("a server's answer", () => {
  it("is read when it has the shape asked for", async () => {
    await expect(answerOf(json({ data: { id: "a" } }), schema)).resolves.toEqual({ data: { id: "a" } });
  });

  it("tells the code, message and request id of a refusal and no secret", async () => {
    const error = {
      code: "forbidden",
      message: "tok-canary1 and shy_canary2 are refused",
      requestId: "req-1",
    };
    const failure = await failureOf(json({ error, extra: "tok-canary1" }, 403), ["tok-canary1"]);
    expect(failure.exit).toBe(4);
    expect(failure.message).toBe("[hidden] and [hidden] are refused");
    expect(failure.details).toEqual(["code: forbidden", "request id: req-1"]);
  });
});

describe("the reason a server gives", () => {
  it.each([
    ["agent_policy_required", "An Owner or Admin"],
    ["agent_kind_not_allowed", "Settings > Agents"],
    ["channel_not_connected", "channels connect"],
    ["channel_still_scheduled", "posts unschedule"],
    ["in_the_past", "--at"],
    ["held_by_client", "releases it in the web app"],
    ["not_partial", "posts status"],
    ["post_in_flight", "posts status"],
    ["publish_resolve_needed", "Only the post's author, an Admin or an Owner can stop"],
    ["media_unavailable", "media upload"],
    ["storage_full", "media library"],
    ["too_large", "smaller file"],
    ["heic_unsupported", "JPEG"],
    ["media_preparing", "again"],
    ["some_new_reason", undefined],
  ])("prints the reason %s and what to do next", async (reason, next) => {
    const error = { code: "conflict", message: "It conflicts.", details: { reason }, requestId: "req-1" };
    const failure = await failureOf(json({ error }, 409));
    expect(failure.details.slice(0, 3)).toEqual(["code: conflict", `reason: ${reason}`, "request id: req-1"]);
    expect(failure.details[3]?.includes(next ?? "")).toBe(next === undefined ? undefined : true);
  });

  it("prints the field and the rule of an input the server did not take", async () => {
    const details = { target: "json", field: "draft.variants.0.text", rule: "type" };
    const error = { code: "validation_failed", message: "input failed validation", details };
    const failure = await failureOf(json({ error }, 400));
    expect(failure.details).toEqual(expect.arrayContaining(["field: draft.variants.0.text", "rule: type"]));
  });

  it.each([
    ["is too long", { reason: "r".repeat(101) }],
    ["is no text", { reason: 7 }],
    ["carries a secret", { reason: "shy_canary1" }],
  ])("still tells code and message when the reason %s", async (_name, details) => {
    const error = { code: "conflict", message: "It conflicts.", details };
    const failure = await failureOf(json({ error }, 409));
    expect(failure.message).toBe("It conflicts.");
    expect(failure.details.join()).not.toMatch(/canary|rrrr|7/);
  });

  it.each([
    ["an error that is no JSON", new Response("<html>shy_canary1", { status: 502 }), 1],
    ["a success that is no JSON", new Response("<html>shy_canary1"), 1],
    ["a success of another shape", json({ data: { id: 1, key: "shy_canary1" } }), 1],
  ])("repeats nothing of %s", async (_name, response, exit) => {
    const failure = await failureOf(response);
    expect(failure.exit).toBe(exit);
    expect([failure.message, ...failure.details].join()).not.toContain("canary");
  });
});

describe("what a server says to do", () => {
  const PAGE = "https://example.test/w/w1/channels";
  const refused = { code: "conflict", message: "It conflicts.", requestId: "req-1" };

  it.each([
    ["the next step and the page", { next_step: "Do this.", fix_url: PAGE }, ["Do this.", PAGE]],
    ["a next step with no page", { next_step: "Do this.", fix_url: null }, ["Do this."]],
    ["no secret in them", { next_step: "Send tok-canary1.", fix_url: null }, ["Send [hidden]."]],
  ])("is printed: %s", async (_name, fields, told) => {
    const failure = await failureOf(json({ error: { ...refused, ...fields } }, 409), ["tok-canary1"]);
    for (const text of told) expect(failure.details.join("\n")).toContain(text);
    expect(failure.details.join("\n")).not.toMatch(/canary|null/);
  });

  it("is left out of the answer of a server that sends neither", async () => {
    const failure = await failureOf(json({ error: refused }, 409));
    expect(failure.details).toEqual(["code: conflict", "request id: req-1"]);
  });
});

describe("a token or key the server no longer takes", () => {
  it.each([
    ["unauthenticated", "Sign in and try again.", "Sign in again with shoutory-cli login."],
    // Signing in again does not mend a key.
    ["api_key_inactive", "Ask an admin to restore that access.", "Ask an admin to restore that access."],
  ])("%s is answered with what mends it", async (code, next_step, told) => {
    const error = { code, message: "Authentication is required.", next_step };
    const failure = await failureOf(json({ error }, 401));
    expect(failure.exit).toBe(3);
    expect(failure.details).toEqual([`code: ${code}`, told]);
  });
});

const posting = { method: "POST", path: "/api/v1/workspaces/w/posts", body: "{}" };

function world(answers: (() => Response)[]) {
  const { transport, requests } = fakeTransport(() => (answers.shift() ?? (() => json({}, 201)))());
  const waits: number[] = [];
  const sleep = (milliseconds: number) => {
    waits.push(milliseconds);
    return Promise.resolve();
  };
  const api = { server: new URL("https://example.test"), transport };
  const keys = () => requests.map((sent) => sent.headers.get("idempotency-key"));
  return { api, sleep, waits, keys };
}

const write = (api: ReturnType<typeof world>["api"], sleep: (milliseconds: number) => Promise<void>) =>
  sendWrite(api, posting, { sleep, look: "with the list" });

const busy =
  (status: number, headers: Record<string, string> = { "retry-after": "3" }) =>
  () =>
    new Response("{}", { status, headers });
const unreachable = (): Response => {
  throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
};

describe("a write that is sent again", () => {
  it.each([
    ["the server is busy with the same key", busy(409), 3000],
    ["the server asks to wait", busy(429), 3000],
    ["no answer came back", unreachable, 1000],
  ])("keeps its key when %s", async (_name, failure, wait) => {
    const { api, sleep, waits, keys } = world([failure]);
    await expect(write(api, sleep)).resolves.toMatchObject({ status: 201 });
    expect(keys()).toHaveLength(2);
    expect(new Set(keys()).size).toBe(1);
    expect(waits).toEqual([wait]);
  });

  it.each([
    ["a conflict without a wait", busy(409, {})],
    ["a wait longer than a minute", busy(429, { "retry-after": "61" })],
    ["a server error", busy(500)],
  ])("is not sent again after %s", async (_name, failure) => {
    const { api, sleep, keys } = world([failure]);
    await write(api, sleep).catch(() => undefined);
    expect(keys()).toHaveLength(1);
  });

  it("is given up after three tries", async () => {
    const { api, sleep, keys } = world([unreachable, unreachable, unreachable, unreachable]);
    await expect(write(api, sleep)).rejects.toThrow();
    expect(keys()).toHaveLength(3);
  });

  it("has a new key on every run", async () => {
    const { api, sleep, keys } = world([]);
    await write(api, sleep);
    await write(api, sleep);
    expect(new Set(keys()).size).toBe(2);
  });
});

describe("a write that may have gone through", () => {
  const refused = (): Response => {
    throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
  };
  const failed = () => json({ error: { code: "internal_error", message: "Something went wrong." } }, 502);

  it.each([
    ["no try was answered", [unreachable, unreachable, unreachable]],
    ["the server failed", [failed]],
    ["a lost try is followed by no connection", [unreachable, refused, refused]],
  ])("says so, and where to look, when %s", async (_name, answers) => {
    const { api, sleep } = world(answers);
    const failure = await write(api, sleep).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CliError);
    const { exit, details } = failure as CliError;
    expect(exit).toBe(1);
    expect(details).toContain("It may have gone through: look with the list before trying again.");
  });

  it("says nothing of the sort when no try left this computer", async () => {
    const { api, sleep } = world([refused, refused, refused]);
    await expect(write(api, sleep)).rejects.toThrow(TypeError);
  });
});
