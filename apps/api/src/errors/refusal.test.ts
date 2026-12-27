import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TEXTS } from "@shoutory/core/reasons/en";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { createLogger } from "../logging/logger.js";
import { createFsDriver } from "../storage/fs-driver.js";
import { errorResponse, isUnavailable, Refusal, toRefusal } from "./refusal.js";

describe("the answer of a link that cannot be used", () => {
  it("is a 400 with its own code and a fixed message that echoes no input", async () => {
    const app = new Hono();
    app.onError((error, c) => errorResponse(c as never, toRefusal(error)));
    app.get("/link", () => {
      throw new Refusal("link_unusable", "token abc123 was rejected");
    });
    const answer = await app.request("/link");
    const body = (await answer.json()) as { error: { code: string; message: string } };
    expect([answer.status, body.error.code]).toEqual([400, "link_unusable"]);
    expect(body.error.message).toBe("This link can no longer be used.");
  });
});

describe("what an error body says beside its code", () => {
  const WORKSPACE = "01900000-0000-7000-8000-000000000001";
  const ORIGIN = "https://shoutory.example.test";
  const answerTo = async (refusal: Refusal, workspaceId?: string) => {
    const app = new Hono<{ Variables: { workspaceId: string | undefined; publicOrigin: string } }>();
    app.use(async (c, next) => {
      c.set("publicOrigin", ORIGIN);
      c.set("workspaceId", workspaceId);
      await next();
    });
    app.onError((error, c) => errorResponse(c as never, toRefusal(error)));
    app.get("/refused", () => {
      throw refusal;
    });
    return ((await (await app.request("/refused")).json()) as { error: Record<string, unknown> }).error;
  };
  const DISCONNECTED = new Refusal("conflict", "refused", { details: { reason: "channel_not_connected" } });
  const WORDS = { message: expect.any(String), next_step: expect.stringMatching(/\S/) };

  it("gives a catalogued reason its own words and the page of the workspace that fixes it", async () => {
    const said = await answerTo(DISCONNECTED, WORKSPACE);
    const plain = await answerTo(new Refusal("conflict", "refused"), WORKSPACE);
    expect(said).toMatchObject({ ...WORDS, fix_url: `${ORIGIN}/w/${WORKSPACE}/channels` });
    expect(said.message).not.toBe(plain.message);
    expect(said.details).toEqual({ reason: "channel_not_connected" });
  });

  it("links a webhook's refusal to the page of the endpoint the call named", async () => {
    const endpoint = "01900000-0000-7000-8000-000000000002";
    const app = new Hono<{ Variables: { workspaceId: string; publicOrigin: string } }>();
    app.use(async (c, next) => {
      c.set("publicOrigin", ORIGIN);
      c.set("workspaceId", WORKSPACE);
      await next();
    });
    app.onError((error, c) => errorResponse(c as never, toRefusal(error)));
    app.get("/hooks/:id", () => {
      throw new Refusal("conflict", "refused", { details: { reason: "webhook_wrong_state" } });
    });
    const body = (await (await app.request(`/hooks/${endpoint}`)).json()) as { error: { fix_url: string } };
    expect(body.error.fix_url).toBe(`${ORIGIN}/w/${WORKSPACE}/settings/webhooks/${endpoint}`);
  });

  it("gives a file's reject reason the words of the file", async () => {
    const corrupt = new Refusal("unprocessable_content", "refused", { details: { reason: "corrupt" } });
    expect((await answerTo(corrupt, WORKSPACE)).message).toBe(TEXTS["file.corrupt"].message);
  });

  it("gives a code with no reason a next step and no page", async () => {
    const said = await answerTo(new Refusal("conflict", "refused"), WORKSPACE);
    expect(said).toMatchObject({ ...WORDS, fix_url: null });
  });

  it("names no page where the answer has no workspace", async () => {
    expect(await answerTo(DISCONNECTED)).toMatchObject({ ...WORDS, fix_url: null });
  });
});

describe("a write a full disk refuses", () => {
  it("is answered 503 as before and logged with the system's code once, and no path", async () => {
    const root = await mkdtemp(join(tmpdir(), "shoutory-full-"));
    const lines: string[] = [];
    const logger = createLogger({ secrets: [], stream: { write: (line) => void lines.push(line) } });
    const full = Object.assign(new Error(`ENOSPC: no space left on device, write '${root}'`), {
      code: "ENOSPC",
    });
    const body = new ReadableStream<Uint8Array>({ pull: (controller) => controller.error(full) });
    const app = new Hono();
    // The same fields the app's own error handler logs.
    app.onError((error, c) => {
      const refusal = toRefusal(error);
      logger.error({ code: refusal.code, err: error }, "request failed");
      return errorResponse(c as never, refusal);
    });
    app.put("/file", async () => {
      await createFsDriver(root).put("media/one.bin", body, 1024, {});
      return new Response();
    });
    const answer = await app.request("/file", { method: "PUT" });
    await rm(root, { recursive: true, force: true });
    expect(answer.status).toBe(503);
    expect(((await answer.json()) as { error: { code: string } }).error.code).toBe("service_unavailable");
    expect(lines.join("").match(/ENOSPC/g)).toHaveLength(1);
    expect(lines.join("")).not.toContain("shoutory-full-");
  });
});

const refused = () => Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
const coded = (code: string, syscall?: string) => Object.assign(new Error("failed"), { code, syscall });
const wrapped = (inner: Error, depth: number): Error =>
  depth === 0 ? inner : wrapped(new Error("Failed query", { cause: inner }), depth - 1);

describe("a database outage behind wrapper errors", () => {
  it.each([
    ["one wrapper (the query builder's error)", wrapped(refused(), 1), true],
    ["five wrappers", wrapped(refused(), 5), true],
    ["six wrappers, past the bound", wrapped(refused(), 6), false],
    [
      "a server with no free connection slot (53300)",
      Object.assign(new Error("sorry, too many clients already"), { code: "53300" }),
      true,
    ],
    ["a wrapper around a plain failure", wrapped(new Error("syntax error"), 1), false],
    ["a full disk (53100)", coded("53100"), true],
    ["an I/O error (58030)", coded("58030"), true],
    ["a server out of memory (53200)", coded("53200"), true],
    ["a server out of resources (53000)", coded("53000"), true],
    ["a deadlock (40P01)", wrapped(coded("40P01"), 1), true],
    ["a lock wait that ended (55P03)", coded("55P03"), true],
    ["a stalled session the server closed (25P03)", coded("25P03"), true],
    ["a host name that does not resolve now", coded("EAI_AGAIN", "getaddrinfo"), true],
    ["a host name that is not found", wrapped(coded("ENOTFOUND", "getaddrinfo"), 1), true],
    [
      "a query on a connection that had already failed",
      wrapped(new Error("Client has encountered a connection error and is not queryable"), 1),
      true,
    ],
    ["a query on a connection that was closed", new Error("Client was closed and is not queryable"), true],
    ["a limit our own functions raise for a client (53400)", coded("53400"), false],
    ["ENOTFOUND of another call", coded("ENOTFOUND", "open"), false],
    ["ENOTFOUND with no call named", coded("ENOTFOUND"), false],
  ])("%s is classified from its cause chain", (_name, error, unavailable) => {
    expect(isUnavailable(error)).toBe(unavailable);
    expect(toRefusal(error).code).toBe(unavailable ? "service_unavailable" : "internal_error");
  });
});
