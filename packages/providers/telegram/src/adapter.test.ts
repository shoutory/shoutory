import { SealedSecret } from "@shoutory/core/crypto";
import type { AdapterContext } from "@shoutory/provider-sdk/adapter";
import { throughTransport } from "@shoutory/provider-sdk/conformance/run";
import { describe, expect, it } from "vitest";
import { createTelegramAdapter } from "./adapter.js";
import { telegramManifest } from "./manifest.js";

const TOKEN = '777000:canary-bot-token"1';
const CHAT = "-1001234567890";
const account = { accessToken: new SealedSecret(TOKEN), providerAccountId: CHAT };
const now = () => new Date("2026-11-27T00:00:00Z");

interface Call {
  readonly method: string;
  readonly url: string;
  readonly contentType: string | null;
  readonly body: unknown;
}

type Answer = Response | Error;

// The bot token is a path segment, so a fake that routes by method name sees exactly what the egress client would log.
// A list of answers is played in order, one per call.
function fake(answers: Readonly<Record<string, Answer | Answer[]>>): {
  context: AdapterContext;
  calls: Call[];
} {
  const calls: Call[] = [];
  const queues = new Map(Object.entries(answers).map(([method, one]) => [method, [one].flat()]));
  const send: typeof fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = url.slice(url.lastIndexOf("/") + 1);
    const text = typeof init?.body === "string" ? init.body : null;
    const contentType = new Headers(init?.headers).get("content-type");
    calls.push({ method, url, contentType, body: text === null ? init?.body : JSON.parse(text) });
    const answer = queues.get(method)?.shift();
    if (answer === undefined) throw new Error(`no answer armed for ${method}`);
    if (answer instanceof Error) throw answer;
    return answer.clone();
  };
  return { context: { fetch: throughTransport(send), now }, calls };
}

// The parts of the multipart body a send put on the wire.
async function formOf(call: Call | undefined): Promise<FormData> {
  const headers = { "content-type": call?.contentType ?? "" };
  return new Response(call?.body as Uint8Array<ArrayBuffer>, { headers }).formData();
}

const ok = (result: unknown) => Response.json({ ok: true, result });
const refusal = (status: number, description: string, parameters?: unknown) =>
  Response.json({ ok: false, error_code: status, description, parameters }, { status });

const forms = (secret: string): string[] => [
  secret,
  encodeURIComponent(secret),
  Buffer.from(secret).toString("hex"),
  Buffer.from(secret).toString("base64"),
  JSON.stringify(secret).slice(1, -1),
];

// The files travel in the call that makes the post, so that call gets the most a stopping worker can wait for.
it("gives a send with files 100 seconds, inside its lease and its in-flight limit", () => {
  expect(telegramManifest.callTimeoutSeconds).toBe(100);
  expect(telegramManifest.leaseSeconds.commit).toBeGreaterThan(telegramManifest.callTimeoutSeconds);
  expect(telegramManifest.maxInFlightSeconds).toBeGreaterThan(telegramManifest.callTimeoutSeconds);
});

describe("the bot token never leaves the adapter in an answer", () => {
  const leaking = `https://api.telegram.org/bot${TOKEN}/sendMessage`;
  const adapter = createTelegramAdapter();
  const send = (context: AdapterContext) =>
    adapter.commit(context, { idempotencyKey: "canary-1", text: "hello", account });
  const verify = (context: AdapterContext) =>
    adapter.connect?.verifySecret?.(context, { kind: "bot_token", secret: new SealedSecret(TOKEN) });
  const poll = (context: AdapterContext) =>
    adapter.connect?.pollChallenge?.(context, { botToken: new SealedSecret(TOKEN), offset: 3 });
  const inspect = (context: AdapterContext) =>
    adapter.inspect(context, { accessToken: new SealedSecret(TOKEN), providerAccountId: CHAT });
  const bot = ok({ id: 42, username: "shoutory_bot" });
  it.each([
    ["a network error that names the URL", send, { sendMessage: new Error(`fetch failed ${leaking}`) }],
    [
      "a 5xx whose body repeats the URL",
      send,
      { sendMessage: new Response(`bad gateway for ${leaking}`, { status: 502 }) },
    ],
    [
      "a refusal whose description repeats the token",
      send,
      { sendMessage: refusal(400, `Bad Request: ${TOKEN} is not valid`) },
    ],
    ["a revoked token", send, { sendMessage: refusal(401, "Unauthorized") }],
    ["a thrown error from verifying the secret", verify, { getMe: new Error(`fetch failed ${leaking}`) }],
    [
      "a poll whose getUpdates fails with the URL",
      poll,
      { getMe: bot, getUpdates: new Error(`fetch failed ${leaking}`) },
    ],
    [
      "a poll whose getUpdates is refused with the token in the text",
      poll,
      { getMe: bot, getUpdates: refusal(400, `Bad Request: ${TOKEN}`) },
    ],
    [
      "an inspect whose getChatMember fails with the URL",
      inspect,
      { getMe: bot, getChat: ok({ type: "channel" }), getChatMember: new Error(`fetch failed ${leaking}`) },
    ],
    [
      "an inspect whose getChat answers a 5xx repeating the URL",
      inspect,
      { getMe: bot, getChat: new Response(`bad gateway for ${leaking}`, { status: 502 }) },
    ],
  ])("%s", async (_name, run, answers) => {
    const { context } = fake(answers);
    const shown = JSON.stringify(await run(context));
    for (const form of forms(TOKEN)) expect(shown).not.toContain(form);
  });
});

describe("a send that may have been taken is an unknown outcome", () => {
  it.each([
    ["message id 0", () => ok({ message_id: 0, chat: { id: -1 }, date: 1 })],
    ["a 5xx", () => new Response("upstream error", { status: 502 })],
    ["an answer cut off mid-body", () => new Response('{"ok":true,"result":{"message_', { status: 200 })],
    ["a network error after the request left", () => new Error("socket hang up")],
  ])("%s", async (_name, answer) => {
    const { context, calls } = fake({ sendMessage: answer() });
    const result = await createTelegramAdapter().commit(context, {
      idempotencyKey: "unknown-1",
      text: "hello",
      account,
    });
    expect(result).toMatchObject({ ok: false, effect: "possible", errorClass: "unknown" });
    expect(result.externalId).toBeUndefined();
    expect(calls).toHaveLength(1);
  });
});

describe("connecting a bot answers a fixed reason", () => {
  it.each([
    [
      "a webhook is set",
      {
        getMe: ok({ id: 1, username: "shoutory_bot" }),
        getWebhookInfo: ok({ url: "https://x.example/hook" }),
      },
      "webhook_set",
    ],
    ["the token is revoked", { getMe: refusal(401, "Unauthorized") }, "token_revoked"],
  ] as const)("%s", async (_name, answers, code) => {
    const { context } = fake({ ...answers });
    const result = await createTelegramAdapter().connect?.verifySecret?.(context, {
      kind: "bot_token",
      secret: new SealedSecret(TOKEN),
    });
    expect(result).toMatchObject({ ok: false, effect: "none", providerCode: code });
  });

  it.each([
    ["is missing", {}],
    ["is not text", { url: 7 }],
    ["is too long to read", { url: `https://x.example/${"a".repeat(2048)}` }],
  ])("refuses a bot whose webhook address %s, since it may have one", async (_name, info) => {
    const { context } = fake({
      getMe: ok({ id: 1, username: "shoutory_bot" }),
      getWebhookInfo: ok(info),
    });
    const result = await createTelegramAdapter().connect?.verifySecret?.(context, {
      kind: "bot_token",
      secret: new SealedSecret(TOKEN),
    });
    expect(result).toMatchObject({ ok: false, effect: "none", errorClass: "unknown" });
  });
});

describe("the text reaches Telegram as escaped HTML", () => {
  it.each([
    ["bare angle brackets and ampersand", "a < b && c > d", "a &lt; b &amp;&amp; c &gt; d"],
    ["a tag-looking word", "use <script> here", "use &lt;script&gt; here"],
    ["an existing entity is escaped again", "fish &amp; chips", "fish &amp;amp; chips"],
  ])("%s", async (_name, text, sent) => {
    const { context, calls } = fake({ sendMessage: ok({ message_id: 7, chat: { id: -1 }, date: 1 }) });
    const result = await createTelegramAdapter().commit(context, { idempotencyKey: "html-1", text, account });
    expect(result).toMatchObject({ ok: true, effect: "confirmed", externalId: "t:7" });
    expect(calls[0]?.body).toMatchObject({ chat_id: CHAT, text: sent, parse_mode: "HTML" });
  });
});

describe("an error maps by its status and the phrase Telegram documents", () => {
  it.each([
    [400, "Bad Request: not enough rights to send text messages to the chat", "permanent", "bot_cannot_post"],
    [403, "Forbidden: bot was kicked from the channel chat", "permanent", "bot_cannot_post"],
    [400, "Bad Request: chat not found", "permanent", "chat_not_found"],
    [400, "Bad Request: message is too long", "permanent", "text_too_long"],
    [400, "Bad Request: can't parse entities: unexpected end tag", "permanent", "bad_entities"],
    [400, "Bad Request: file is too big", "permanent", "media_refused"],
    [400, "Bad Request: PHOTO_INVALID_DIMENSIONS", "permanent", "media_refused"],
    [400, "Bad Request: IMAGE_PROCESS_FAILED", "permanent", "media_refused"],
    [400, "Bad Request: something new", "permanent", "http_400"],
    [401, "Unauthorized", "auth_revoked", "token_revoked"],
  ])("%i %s", async (status, description, errorClass, providerCode) => {
    const { context } = fake({ sendMessage: refusal(status, description) });
    const result = await createTelegramAdapter().commit(context, {
      idempotencyKey: "map-1",
      text: "hi",
      account,
    });
    expect(result).toMatchObject({ ok: false, effect: "none", errorClass, providerCode });
  });

  it.each(["UND_ERR_CONNECT_TIMEOUT", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"])(
    "a %s connect failure sent nothing and may be retried",
    async (code) => {
      const failure = new TypeError("fetch failed", { cause: Object.assign(new Error("lookup"), { code }) });
      const { context } = fake({ sendMessage: failure });
      const result = await createTelegramAdapter().commit(context, {
        idempotencyKey: "net-1",
        text: "hi",
        account,
      });
      expect(result).toMatchObject({ ok: false, effect: "none", errorClass: "retryable_before_send" });
    },
  );

  it("a 429 carries the seconds Telegram asks to wait", async () => {
    const { context } = fake({
      sendMessage: refusal(429, "Too Many Requests: retry after 12", { retry_after: 12 }),
    });
    const result = await createTelegramAdapter().commit(context, {
      idempotencyKey: "map-2",
      text: "hi",
      account,
    });
    expect(result).toMatchObject({
      ok: false,
      effect: "none",
      errorClass: "rate_limited",
      retryAfterMs: 12_000,
    });
  });
});

const photo = { mime: "image/png", bytes: new Uint8Array([137, 80, 78, 71]) };
const mediaOf = (
  count: number,
  mime = photo.mime,
  size = photo.bytes.length,
): NonNullable<AdapterContext["media"]> => ({
  items: Array.from({ length: count }, () => ({ mime, size, altText: null })),
  read: async () => ({ bytes: photo.bytes, altText: null }),
});

describe("a final answer to a send says whether the file is the cause", () => {
  it.each([
    [400, "Bad Request: file is too big", 1, true],
    [400, "Bad Request: PHOTO_INVALID_DIMENSIONS", 1, true],
    [400, "Bad Request: IMAGE_PROCESS_FAILED", 2, true],
    [413, "Request Entity Too Large", 1, true],
    [400, "Bad Request: message is too long", 1, undefined],
    [400, "Bad Request: not enough rights to send photos to the chat", 1, undefined],
    [400, "Bad Request: something new", 1, undefined],
    [429, "Too Many Requests: retry after 1", 1, undefined],
    [502, "Bad Gateway: file is too big", 1, undefined],
  ])("%i %s", async (status, description, files, fileRefused) => {
    const { context } = fake({
      sendPhoto: refusal(status, description),
      sendMediaGroup: refusal(status, description),
    });
    const result = await createTelegramAdapter().commit(
      { ...context, media: mediaOf(files) },
      { idempotencyKey: "refused-1", text: "t", account, mediaIds: Array.from({ length: files }, String) },
    );
    expect([result.ok, result.fileRefused]).toEqual([false, fileRefused]);
  });

  it("says nothing of a file where the post has none", async () => {
    const { context } = fake({ sendMessage: refusal(413, "Request Entity Too Large") });
    const result = await createTelegramAdapter().commit(context, {
      idempotencyKey: "refused-2",
      text: "t",
      account,
    });
    expect([result.ok, result.fileRefused]).toEqual([false, undefined]);
  });
});

describe("images and albums", () => {
  it("one image goes as a multipart photo with the escaped text as its caption", async () => {
    const { context, calls } = fake({ sendPhoto: ok({ message_id: 9 }) });
    const result = await createTelegramAdapter().commit(
      { ...context, media: mediaOf(1) },
      { idempotencyKey: "photo-1", text: "a < b", account, mediaIds: ["0"] },
    );
    expect(result).toMatchObject({ ok: true, externalId: "p:9" });
    const form = await formOf(calls[0]);
    expect([form.get("chat_id"), form.get("caption"), form.get("parse_mode")]).toEqual([
      CHAT,
      "a &lt; b",
      "HTML",
    ]);
    const sent = form.get("photo") as File;
    expect([sent.name, sent.type]).toEqual(["file0.png", "image/png"]);
    expect([...new Uint8Array(await sent.arrayBuffer())]).toEqual([...photo.bytes]);
  });

  it("an album keeps the id of every message and the caption sits on the first", async () => {
    const { context, calls } = fake({
      sendMediaGroup: ok([{ message_id: 11 }, { message_id: 12 }, { message_id: 13 }]),
    });
    const result = await createTelegramAdapter().commit(
      { ...context, media: mediaOf(3) },
      { idempotencyKey: "album-1", text: "caption", account, mediaIds: ["0", "1", "2"] },
    );
    expect(result).toMatchObject({ ok: true, externalId: "a:11,12,13" });
    const form = await formOf(calls[0]);
    const group = JSON.parse(String(form.get("media")));
    expect(group.map((item: { caption?: string }) => item.caption)).toEqual([
      "caption",
      undefined,
      undefined,
    ]);
    expect(group.map((item: { media: string }) => (form.get(item.media.slice(9)) as File).name)).toEqual([
      "file0.png",
      "file1.png",
      "file2.png",
    ]);
  });

  it.each([
    ["one message for two files", 2, [11]],
    ["two messages for three files", 3, [11, 12]],
    ["four messages for three files", 3, [11, 12, 13, 14]],
  ])("an album answered with %s is an unknown outcome", async (_name, files, ids) => {
    const { context } = fake({ sendMediaGroup: ok(ids.map((id) => ({ message_id: id }))) });
    const result = await createTelegramAdapter().commit(
      { ...context, media: mediaOf(files) },
      {
        idempotencyKey: "album-2",
        text: "",
        account,
        mediaIds: Array.from({ length: files }, (_one, index) => String(index)),
      },
    );
    expect(result).toMatchObject({ ok: false, effect: "possible", errorClass: "unknown" });
  });
});

describe("a send that holds fewer ids than files", () => {
  it("still sends every file of the post", async () => {
    const { context, calls } = fake({ sendMediaGroup: ok([{ message_id: 4 }, { message_id: 5 }]) });
    const result = await createTelegramAdapter().commit(
      { ...context, media: mediaOf(2) },
      { idempotencyKey: "short-1", text: "t", account, mediaIds: ["0"] },
    );
    expect(result).toMatchObject({ ok: true, externalId: "a:4,5" });
    expect(JSON.parse(String((await formOf(calls[0])).get("media")))).toHaveLength(2);
  });
});

const shaped = (width: number, height: number): NonNullable<AdapterContext["media"]> => ({
  ...mediaOf(1),
  items: [{ mime: photo.mime, size: photo.bytes.length, altText: null, width, height }],
});

const moving = (size: number): NonNullable<AdapterContext["media"]> => ({
  ...mediaOf(1),
  items: [{ mime: "image/webp", size, altText: null, animated: true }],
});

describe("a post of blank text", () => {
  it.each([
    ["with no file is refused with no request", undefined, { ok: false, providerCode: "text_empty" }, []],
    ["with a file goes out", mediaOf(1), { ok: true }, ["sendPhoto"]],
  ])("%s", async (_name, media, expected, methods) => {
    const { context, calls } = fake({ sendPhoto: ok({ message_id: 3 }) });
    const result = await createTelegramAdapter().commit(media ? { ...context, media } : context, {
      idempotencyKey: "blank-1",
      text: " \n ",
      account,
      ...(media ? { mediaIds: ["0"] } : {}),
    });
    expect(result).toMatchObject(expected);
    expect(calls.map((call) => call.method)).toEqual(methods);
  });
});

describe("what is checked before an image is sent", () => {
  it("accepts an alt text, which Telegram carries nowhere, and does not send it", async () => {
    const { context, calls } = fake({ sendPhoto: ok({ message_id: 5 }) });
    const media = {
      items: [{ mime: photo.mime, size: photo.bytes.length, altText: "alt-words" }],
      read: async () => ({ bytes: photo.bytes, altText: "alt-words" }),
    };
    const result = await createTelegramAdapter().commit(
      { ...context, media },
      { idempotencyKey: "alt-1", text: "t", account, mediaIds: ["0"] },
    );
    expect(result).toMatchObject({ ok: true, externalId: "p:5" });
    expect(Buffer.from(calls[0]?.body as Uint8Array).toString("latin1")).not.toContain("alt-words");
  });

  it.each([
    ["a caption over 1024 characters", "x".repeat(1025), mediaOf(1), "caption_too_long"],
    ["eleven images", "ok", mediaOf(11), "too_many_media"],
    ["a video type Telegram does not play", "ok", mediaOf(1, "video/webm"), "media_unsupported"],
    ["a photo one byte over 10 MB", "ok", mediaOf(1, "image/png", 10_000_001), "media_too_large"],
    ["a moving WebP, sent as a photo, over 10 MB", "ok", moving(10_000_001), "media_too_large"],
    ["a width and height over 10000 together", "ok", shaped(6000, 4001), "media_refused"],
    ["a photo over 20 times longer than wide", "ok", shaped(2001, 100), "media_refused"],
  ])("%s is refused before anything is sent", async (_name, text, media, code) => {
    const { context, calls } = fake({});
    const result = await createTelegramAdapter().prepare(
      { ...context, media },
      { idempotencyKey: "refuse-1", text, account },
    );
    expect(result).toMatchObject({ ok: false, effect: "none", errorClass: "permanent", providerCode: code });
    expect(result.fileRefused).toBe(code === "caption_too_long" ? undefined : true);
    expect(calls).toHaveLength(0);
  });

  it("prepare answers one position per call so each medium is checked", async () => {
    const { context } = fake({});
    const adapter = createTelegramAdapter();
    const first = await adapter.prepare(
      { ...context, media: mediaOf(2) },
      { idempotencyKey: "p-1", text: "t", account, mediaIds: [] },
    );
    const last = await adapter.prepare(
      { ...context, media: mediaOf(2) },
      { idempotencyKey: "p-1", text: "t", account, mediaIds: ["0", "1"] },
    );
    expect(first.upload).toEqual({ mediaId: "0" });
    expect(last).toMatchObject({ ok: true, effect: "none" });
    expect(last.upload).toBeUndefined();
  });
});

const lostAnswers = [
  ["a 5xx", () => new Response("upstream error", { status: 502 })],
  ["a cut connection", () => new Error("socket hang up")],
] as const;

describe("a video, a GIF and a mixed album", () => {
  // [the file, the method, the field its bytes go in, the file name, the kind the id keeps]
  it.each([
    ["video/mp4", "sendVideo", "video", "file0.mp4", "v"],
    ["image/gif", "sendAnimation", "animation", "file0.gif", "g"],
  ])("sends %s with %s", async (mime, method, field, filename, kind) => {
    const { context, calls } = fake({ [method]: ok({ message_id: 9 }) });
    const result = await createTelegramAdapter().commit(
      { ...context, media: mediaOf(1, mime) },
      { idempotencyKey: "kind-1", text: "a <b", account, mediaIds: ["0"] },
    );
    expect(result).toMatchObject({ ok: true, externalId: `${kind}:9` });
    const form = await formOf(calls[0]);
    expect((form.get(field) as File).name).toBe(filename);
    expect(form.get("caption")).toBe("a &lt;b");
  });

  it("names each file of a mixed album by what it is", async () => {
    const { context, calls } = fake({ sendMediaGroup: ok([{ message_id: 4 }, { message_id: 5 }]) });
    const media: NonNullable<AdapterContext["media"]> = {
      items: ["image/png", "video/mp4"].map((mime) => ({ mime, size: 4, altText: null })),
      read: async () => ({ bytes: photo.bytes, altText: null }),
    };
    const result = await createTelegramAdapter().commit(
      { ...context, media },
      { idempotencyKey: "mixed-1", text: "t", account },
    );
    expect(result).toMatchObject({ ok: true, externalId: "a:4,5" });
    const group = JSON.parse(String((await formOf(calls[0])).get("media")));
    expect(group.map((item: { type: string }) => item.type)).toEqual(["photo", "video"]);
  });
});

describe("the shape and length of a video", () => {
  const measured = (mime: string, facts: object): NonNullable<AdapterContext["media"]> => ({
    items: [{ mime, size: 4, altText: null, ...facts }],
    read: async () => ({ bytes: photo.bytes, altText: null }),
  });
  const full = { width: 640, height: 360, durationMs: 12_600 };

  // [what, the file, what is known of it, the method, width, height and duration as sent]
  it.each([
    ["a video with its size and length", "video/mp4", full, "sendVideo", ["640", "360", "13"]],
    ["a video nothing is known of", "video/mp4", {}, "sendVideo", [null, null, null]],
    ["an animation", "image/gif", full, "sendAnimation", [null, null, null]],
  ])("states of %s", async (_name, mime, facts, method, stated) => {
    const { context, calls } = fake({ [method]: ok({ message_id: 9 }) });
    await createTelegramAdapter().commit(
      { ...context, media: measured(mime, facts) },
      { idempotencyKey: "size-1", text: "t", account, mediaIds: ["0"] },
    );
    const form = await formOf(calls[0]);
    expect(["width", "height", "duration"].map((name) => form.get(name))).toEqual(stated);
  });

  it("states the size and length of a video in an album, on its own entry", async () => {
    const { context, calls } = fake({ sendMediaGroup: ok([{ message_id: 4 }, { message_id: 5 }]) });
    const media: NonNullable<AdapterContext["media"]> = {
      items: ["image/png", "video/mp4"].map((mime) => ({ mime, size: 4, altText: null, ...full })),
      read: async () => ({ bytes: photo.bytes, altText: null }),
    };
    await createTelegramAdapter().commit(
      { ...context, media },
      { idempotencyKey: "size-2", text: "", account },
    );
    const group = JSON.parse(String((await formOf(calls[0])).get("media")));
    expect(group).toEqual([
      { type: "photo", media: "attach://file0" },
      { type: "video", media: "attach://file1", width: 640, height: 360, duration: 13 },
    ]);
  });
});

// A send of files that may have arrived is never made again by the adapter, and nothing can read it back.
describe("a video, a GIF or a mixed album whose answer is lost is an unknown outcome", () => {
  const files = (...mimes: string[]): NonNullable<AdapterContext["media"]> => ({
    items: mimes.map((mime) => ({ mime, size: photo.bytes.length, altText: null })),
    read: async () => ({ bytes: photo.bytes, altText: null }),
  });
  it.each(
    (
      [
        ["sendVideo", files("video/mp4")],
        ["sendAnimation", files("image/gif")],
        ["sendMediaGroup", files("image/png", "video/mp4")],
      ] as const
    ).flatMap(([method, media]) =>
      lostAnswers.map(([name, answer]) => [method, name, media, answer] as const),
    ),
  )("%s answered with %s", async (method, _name, media, answer) => {
    const { context, calls } = fake({ [method]: answer() });
    const result = await createTelegramAdapter().commit(
      { ...context, media },
      { idempotencyKey: "video-1", text: "t", account },
    );
    expect(result).toMatchObject({ ok: false, effect: "possible", errorClass: "unknown" });
    expect(calls.map((call) => call.method)).toEqual([method]);
  });
});

describe("a reply part or a first comment", () => {
  const reply = (replyToExternalId: string) => ({
    idempotencyKey: "reply-1",
    text: "next",
    account,
    replyToExternalId,
  });

  it("is one of the follow-up messages the manifest declares", () => {
    expect([...telegramManifest.followUpRoles].sort()).toEqual(["first_comment", "thread_reply"]);
  });

  // [the parent's id, the message replied to]: an album is answered at its first message
  it.each([
    ["t:5", 5],
    ["p:6", 6],
    ["a:7,8", 7],
  ])("replies to %s and never goes out as a plain message", async (parent, id) => {
    const { context, calls } = fake({ sendMessage: ok({ message_id: 9 }) });
    const result = await createTelegramAdapter().commit(context, reply(parent));
    expect(result).toMatchObject({ ok: true, externalId: "t:9" });
    expect(calls[0]?.body).toMatchObject({
      reply_parameters: { message_id: id, allow_sending_without_reply: false },
    });
  });

  it("sends nothing for a parent id that names no message", async () => {
    const { context, calls } = fake({ sendMessage: ok({ message_id: 9 }) });
    const result = await createTelegramAdapter().commit(context, reply("x:5"));
    expect(result).toMatchObject({ ok: false, effect: "none", errorClass: "permanent" });
    expect(calls).toHaveLength(0);
  });

  it.each(lostAnswers)("is an unknown outcome after %s, with one request", async (_name, answer) => {
    const { context, calls } = fake({ sendMessage: answer() });
    const result = await createTelegramAdapter().commit(context, reply("t:5"));
    expect(result).toMatchObject({ ok: false, effect: "possible", errorClass: "unknown" });
    expect(calls.map((call) => call.body)).toEqual([
      expect.objectContaining({ reply_parameters: expect.anything() }),
    ]);
  });
});

const post = (externalId: string) => ({ externalId, account });

describe("editing and deleting", () => {
  it.each([
    ["text", "t:5", "editMessageText", { text: "new &lt;" }],
    ["a photo caption", "p:5", "editMessageCaption", { caption: "new &lt;" }],
    ["the first message of an album", "a:5,6", "editMessageCaption", { caption: "new &lt;" }],
    ["a video caption", "v:5", "editMessageCaption", { caption: "new &lt;" }],
    ["a GIF caption", "g:5", "editMessageCaption", { caption: "new &lt;" }],
  ])("an edit of %s", async (_name, externalId, method, fields) => {
    const { context, calls } = fake({ [method]: ok({ message_id: 5 }) });
    const result = await createTelegramAdapter().edit?.(context, post(externalId), { text: "new <" });
    expect(result).toMatchObject({ ok: true, effect: "confirmed", externalId });
    expect(calls[0]).toMatchObject({
      method,
      body: { chat_id: CHAT, message_id: 5, parse_mode: "HTML", ...fields },
    });
  });

  it("an edit that changes nothing is an applied edit", async () => {
    const { context } = fake({ editMessageText: refusal(400, "Bad Request: message is not modified") });
    const result = await createTelegramAdapter().edit?.(context, post("t:5"), { text: "same" });
    expect(result).toMatchObject({ ok: true, effect: "confirmed" });
  });

  it("a delete of one message", async () => {
    const { context, calls } = fake({ deleteMessage: ok(true) });
    const result = await createTelegramAdapter().delete(context, post("t:5"));
    expect(result).toMatchObject({ ok: true, effect: "confirmed" });
    expect(calls[0]).toMatchObject({ method: "deleteMessage", body: { chat_id: CHAT, message_id: 5 } });
  });

  it.each([
    ["a message already gone", "Bad Request: message to delete not found", { ok: true, effect: "none" }],
    [
      "a message too old to delete",
      "Bad Request: message can't be deleted",
      { ok: false, effect: "none", providerCode: "action_refused" },
    ],
  ])("a delete of %s", async (_name, description, expected) => {
    const { context } = fake({ deleteMessage: refusal(400, description) });
    expect(await createTelegramAdapter().delete(context, post("t:5"))).toMatchObject(expected);
  });
});

// deleteMessages skips what it cannot find and still answers true, so one delete per message is the only proof.
describe("deleting an album", () => {
  const gone = () => refusal(400, "Bad Request: message to delete not found");
  const stuck = () => refusal(400, "Bad Request: message can't be deleted");
  it.each([
    [
      "every message is deleted in order",
      [ok(true), ok(true), ok(true)],
      3,
      { ok: true, effect: "confirmed" },
    ],
    ["one is already gone", [ok(true), gone(), ok(true)], 3, { ok: true, effect: "confirmed" }],
    ["all are already gone", [gone(), gone(), gone()], 3, { ok: true, effect: "none" }],
    [
      "a refusal partway ends it and is the answer",
      [ok(true), stuck(), ok(true)],
      2,
      { ok: false, effect: "none", providerCode: "action_refused" },
    ],
  ])("an album delete where %s", async (_name, answers, sent, expected) => {
    const { context, calls } = fake({ deleteMessage: answers });
    const result = await createTelegramAdapter().delete(context, post("a:5,6,7"));
    expect(result).toMatchObject(expected);
    expect(calls.map((call) => call.method)).toEqual(Array(sent).fill("deleteMessage"));
    expect(calls.map((call) => (call.body as { message_id: number }).message_id)).toEqual(
      [5, 6, 7].slice(0, sent),
    );
  });
});

describe("inspecting the bot in the chat", () => {
  const fine = { ok: true, health: "ok" };
  const barred = { ok: false, errorClass: "permanent" };

  it.each([
    ["the chat creator counts as an admin", "channel", { status: "creator" }, fine],
    [
      "a channel admin without the post right is refused",
      "channel",
      { status: "administrator", can_post_messages: false },
      barred,
    ],
    [
      "a channel admin with the post right",
      "channel",
      { status: "administrator", can_post_messages: true },
      fine,
    ],
    ["a plain member of a channel cannot post", "channel", { status: "member" }, barred],
    ["a plain member of a group may post", "supergroup", { status: "member" }, fine],
    ["a group admin states no post right and may post", "supergroup", { status: "administrator" }, fine],
  ] as const)("%s", async (_name, chatType, member, answer) => {
    const { context } = fake({
      getMe: ok({ id: 42, username: "shoutory_bot" }),
      getChat: ok({ id: -1, type: chatType }),
      getChatMember: ok(member),
    });
    const result = await createTelegramAdapter().inspect(context, {
      accessToken: new SealedSecret(TOKEN),
      providerAccountId: CHAT,
    });
    expect(result).toMatchObject(answer);
  });

  it("a chat the bot was removed from is refused", async () => {
    const { context } = fake({
      getMe: ok({ id: 42, username: "shoutory_bot" }),
      getChat: refusal(400, "Bad Request: chat not found"),
    });
    const result = await createTelegramAdapter().inspect(context, {
      accessToken: new SealedSecret(TOKEN),
      providerAccountId: CHAT,
    });
    expect(result).toMatchObject(barred);
  });
});

describe("the chat's photo", () => {
  const picture = (context: AdapterContext) => createTelegramAdapter().picture?.(context, account);

  it("is none for a chat that has none", async () => {
    const result = await picture(fake({ getChat: ok({ id: -1, type: "channel" }) }).context);
    expect(result).toEqual({ ok: true, effect: "none" });
  });

  // The address of a file holds the token, so nothing but plain segments is ever added to it.
  it.each(["../bot42/deleteWebhook", "photos/a.png?x=1", "photos/%2e%2e/a", "/etc/hosts", "a//b"])(
    "is not fetched from the path %s",
    async (path) => {
      const { context, calls } = fake({
        getChat: ok({ photo: { small_file_id: "small-1" } }),
        getFile: ok({ file_path: path }),
      });
      expect(await picture(context)).toMatchObject({ ok: false, errorClass: "unknown" });
      expect(calls.map((call) => call.method)).toEqual(["getChat", "getFile"]);
    },
  );
});
