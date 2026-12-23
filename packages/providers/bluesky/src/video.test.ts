import { inspect } from "node:util";
import type { AdapterContext, CommitInput, MediaReader } from "@shoutory/provider-sdk/adapter";
import { throughTransport } from "@shoutory/provider-sdk/conformance/run";
import { describe, expect, it } from "vitest";
import { accountOf, DID, makeKeys, PDS } from "../test/support/network.js";
import { createBlueskyAdapter } from "./adapter.js";

const adapter = createBlueskyAdapter();
const account = accountOf(makeKeys());
const NOW = new Date("2026-11-27T00:00:00Z");
const MP4 = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]);
const SERVICE = "svc-canary1";
const BLOB = { $type: "blob", ref: { $link: "bafyvideo1" }, mimeType: "video/mp4", size: MP4.length };

const media: MediaReader = {
  items: [{ mime: "video/mp4", size: MP4.length, altText: "a video", durationMs: 1000 }],
  read: async () => ({ bytes: MP4, altText: "a video" }),
};

const json = (status: number, body: unknown) => Response.json(body, { status });
const job = { jobId: "job-1", did: DID, state: "JOB_STATE_COMPLETED", blob: BLOB };

interface Seen {
  readonly url: URL;
  readonly method: string;
  readonly headers: Headers;
  readonly body: unknown;
}

// Answers by XRPC method name, whichever host the call went to; a method may be answered per call.
function service(answers: Readonly<Record<string, () => Response>> = {}) {
  const seen: Seen[] = [];
  const all: Readonly<Record<string, () => Response>> = {
    "com.atproto.server.getServiceAuth": () => json(200, { token: SERVICE }),
    "app.bsky.video.getUploadLimits": () => json(200, { canUpload: true }),
    "app.bsky.video.uploadVideo": () => json(200, job),
    "app.bsky.video.getJobStatus": () => json(200, { jobStatus: job }),
    ...answers,
  };
  const send: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    seen.push({ url, method: nameOf(url), headers: new Headers(init?.headers), body: init?.body });
    const answer = all[nameOf(url)];
    if (answer === undefined) throw new Error(`no answer armed for ${nameOf(url)}`);
    return answer();
  };
  const context: AdapterContext = { fetch: throughTransport(send), now: () => NOW, media };
  return { context, seen, sent: (name: string) => seen.filter((one) => one.method === name) };
}
const nameOf = (url: URL) => url.pathname.slice("/xrpc/".length);

const input: CommitInput = { idempotencyKey: "video-marker-1", text: "t", account, mediaIds: [] };

const shownIn = (value: unknown) => `${JSON.stringify(value)} ${inspect(value, { depth: null })}`;
const forms = (secret: string) => [
  secret,
  encodeURIComponent(secret),
  Buffer.from(secret).toString("hex"),
  Buffer.from(secret).toString("base64"),
  JSON.stringify(secret).slice(1, -1),
];

const limits = (status: number, body: unknown) => ({
  "app.bsky.video.getUploadLimits": () => json(status, body),
});

// The service answers 401 both for a used-up quota and for a sign-in it does not take; the error code tells them apart
// (bluesky-social/social-app, src/lib/media/video/upload.shared.ts, read 2026-12-23).
describe("a video upload the service refuses", () => {
  it.each([
    ["a used-up quota", 401, { canUpload: false, error: "daily_limit" }],
    ["a canUpload of false in a 200", 200, { canUpload: false }],
  ])("waits an hour after %s and keeps the channel connected", async (_name, status, body) => {
    const { context, sent } = service(limits(status, body));
    const result = await adapter.prepare(context, input);
    expect(result).toMatchObject({
      ok: false,
      effect: "none",
      errorClass: "rate_limited",
      retryAfterMs: 3_600_000,
      postOnlyWait: true,
    });
    expect(sent("app.bsky.video.uploadVideo")).toHaveLength(0);
  });

  it.each(["invalid_token", "missing_identity", "missing_token", "invalid_token: expired"])(
    "is a login fault for %s",
    async (error) => {
      const { context, sent } = service(limits(401, { canUpload: false, error }));
      const result = await adapter.prepare(context, input);
      expect(result).toMatchObject({ ok: false, effect: "none", errorClass: "auth_revoked" });
      expect(sent("app.bsky.video.uploadVideo")).toHaveLength(0);
    },
  );
});

describe("the service tokens of a video upload", () => {
  // [the step that fails, after the tokens were given out]
  it.each([
    ["nothing", {}],
    ["the limits read", limits(500, { error: SERVICE })],
    ["the upload", { "app.bsky.video.uploadVideo": () => json(500, { error: SERVICE, message: SERVICE }) }],
  ])("are in no result and no stored id when %s fails", async (_name, answers) => {
    const { context, sent } = service(answers);
    const result = await adapter.prepare(context, input);
    // Each token is asked for one service and one method only.
    const asked = sent("com.atproto.server.getServiceAuth").map(({ url }) => [
      url.searchParams.get("aud"),
      url.searchParams.get("lxm"),
    ]);
    expect(asked).toContainEqual(["did:web:video.bsky.app", "app.bsky.video.getUploadLimits"]);
    if (!("app.bsky.video.getUploadLimits" in answers))
      expect(asked).toContainEqual([`did:web:${PDS}`, "com.atproto.repo.uploadBlob"]);
    for (const form of forms(SERVICE)) expect(shownIn(result)).not.toContain(form);
  });
});

const held = { jobId: "job-1", state: "JOB_STATE_FAILED" };
const storedId = JSON.stringify({ jobId: "job-1" });

describe("a video the service already holds or is still on", () => {
  it.each([
    ["a finished one", { ...job, error: "already_exists" }],
    ["one in a state of failure", { ...held, error: "already_exists", blob: BLOB }],
  ])("takes a 409 that carries %s as uploaded", async (_name, body) => {
    const { context } = service({ "app.bsky.video.uploadVideo": () => json(409, body) });
    const result = await adapter.prepare(context, input);
    expect(result).toMatchObject({ ok: true, effect: "none", upload: { mediaId: storedId } });
    expect(result.upload?.processing).toBeUndefined();
  });

  const status = (body: unknown) => ({ "app.bsky.video.getJobStatus": () => json(200, { jobStatus: body }) });
  const poll = (body: unknown) => {
    const { context } = service(status(body));
    return adapter.pollMedia?.(context, { mediaIds: [storedId], account });
  };

  it.each([
    ["processing", { jobId: "job-1", state: "JOB_STATE_ENCODING" }, { ready: false, checkInSeconds: 10 }],
    ["finished", job, { ready: true }],
    ["failed to upload", { ...held, failureCode: "pds_upload_failure" }, { ready: false, resend: true }],
    ["failed somehow", { ...held, failureCode: "generic_failure" }, { ready: false, resend: true }],
  ])("polls a job that is %s", async (_name, body, mediaPoll) => {
    expect(await poll(body)).toMatchObject({ ok: true, effect: "none", mediaPoll });
  });

  it.each(["validation_failure", "encoding_failure", "pds_upload_unsupported_blob_size"])(
    "gives a video up for %s",
    async (failureCode) => {
      expect(await poll({ ...held, failureCode })).toMatchObject({
        ok: false,
        effect: "none",
        errorClass: "permanent",
        providerCode: failureCode,
      });
    },
  );
});

// Only an answer that names the file says that the file is the cause; anything else is not told to the person as one.
describe("a final answer to the post of a video says whether the file is the cause", () => {
  it.each([
    ["a type the PDS does not take for the stored file", 400, "InvalidMimeType", true],
    ["a blob the PDS no longer holds", 400, "BlobNotFound", undefined],
    ["a size that differs from the stored blob", 400, "InvalidSize", undefined],
    ["a record it refuses in other words", 400, "InvalidRequest", undefined],
    ["a server fault after the send", 502, "InternalServerError", undefined],
  ])("%s", async (_name, status, error, fileRefused) => {
    const answer = { "com.atproto.repo.createRecord": () => json(status, { error }) };
    const { context } = service(answer);
    const result = await adapter.commit(context, { ...input, mediaIds: [storedId] });
    expect([result.ok, result.fileRefused]).toEqual([false, fileRefused]);
  });
});

describe("the post of a video", () => {
  it("is refused while its file has no uploaded id, and nothing is sent", async () => {
    const { context, seen } = service({ "com.atproto.repo.createRecord": () => json(502, {}) });
    const result = await adapter.commit(context, input);
    expect(result).toMatchObject({ ok: false, effect: "none", errorClass: "permanent" });
    expect(seen).toEqual([]);
  });

  it("names the shape of the file that is sent", async () => {
    const { context, sent } = service({
      "com.atproto.repo.createRecord": () => json(502, {}),
    });
    const items = [
      { mime: "video/mp4", size: MP4.length, altText: null, durationMs: 1000, width: 1080, height: 1920 },
    ];
    await adapter.commit({ ...context, media: { ...media, items } }, { ...input, mediaIds: [storedId] });
    const [record] = sent("com.atproto.repo.createRecord");
    expect(JSON.parse(String(record?.body)).record.embed).toEqual({
      $type: "app.bsky.embed.video",
      video: BLOB,
      aspectRatio: { width: 1080, height: 1920 },
    });
  });
});

describe("a video post whose sending call ends unknown", () => {
  it("reads the finished job before the one createRecord, and is read back, not sent again", async () => {
    let created = 0;
    const { context, seen, sent } = service({
      "com.atproto.repo.createRecord": () => {
        created += 1;
        return json(502, {});
      },
    });
    const prepared = await adapter.prepare(context, input);
    expect(prepared).toMatchObject({ ok: true, effect: "none" });
    const mediaIds = [String(prepared.upload?.mediaId)];
    const result = await adapter.commit(context, { ...input, mediaIds });
    expect(result).toMatchObject({ ok: false, effect: "possible", errorClass: "unknown" });
    const calls = seen.map((one) => one.method);
    expect(calls.lastIndexOf("app.bsky.video.getJobStatus")).toBeGreaterThan(-1);
    expect(calls.lastIndexOf("app.bsky.video.getJobStatus")).toBeLessThan(
      calls.indexOf("com.atproto.repo.createRecord"),
    );
    const [record] = sent("com.atproto.repo.createRecord");
    expect(JSON.parse(String(record?.body))).toMatchObject({
      record: { embed: { $type: "app.bsky.embed.video", video: BLOB, alt: "a video" } },
    });
    expect(created).toBe(1);
  });
});
