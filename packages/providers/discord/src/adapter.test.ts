import { inspect } from "node:util";
import { SealedSecret } from "@shoutory/core/crypto";
import type { AdapterContext } from "@shoutory/provider-sdk/adapter";
import { describe, expect, it, vi } from "vitest";
import {
  accountOf,
  json,
  MESSAGE_ID,
  type Scripted,
  scripted,
  WEBHOOK_ID,
  WEBHOOK_TOKEN,
  WEBHOOK_URL,
} from "../test/support/webhook.js";
import { createDiscordAdapter } from "./adapter.js";
import { discordManifest } from "./manifest.js";

const adapter = createDiscordAdapter();
const forms = (value: string) => [
  value,
  encodeURIComponent(value),
  Buffer.from(value).toString("hex"),
  Buffer.from(value).toString("base64"),
  JSON.stringify(value).slice(1, -1),
];

// The webhook object and the message both name the URL and token in their bodies; none of it may be handed on.
const echo = { webhook_url: WEBHOOK_URL, token: WEBHOOK_TOKEN, note: `${WEBHOOK_URL} ${WEBHOOK_TOKEN}` };
const webhook = { id: WEBHOOK_ID, type: 1, name: "Announcements", channel_id: "323456789012345678", ...echo };
const message = { id: MESSAGE_ID, content: "canary text", ...echo };

type Call = (context: AdapterContext) => Promise<{ ok: boolean }> | undefined;
const post = { externalId: MESSAGE_ID, account: accountOf() };
const CALLS: readonly [string, Call, () => Response][] = [
  [
    "connect",
    (context) =>
      adapter.connect?.verifySecret?.(context, {
        kind: "webhook_url",
        secret: new SealedSecret(WEBHOOK_URL),
      }),
    () => json(200, webhook),
  ],
  [
    "commit",
    (context) =>
      adapter.commit(context, { idempotencyKey: "leak-1", text: "canary text", account: accountOf() }),
    () => json(200, message),
  ],
  ["readBack", (context) => adapter.readBack(context, post), () => json(200, message)],
  ["readSource", (context) => adapter.readSource?.(context, post), () => json(200, message)],
  ["edit", (context) => adapter.edit?.(context, post, { text: "canary text" }), () => json(200, message)],
  ["delete", (context) => adapter.delete(context, post), () => new Response(null, { status: 204 })],
  [
    "inspect",
    (context) => adapter.inspect(context, { accessToken: new SealedSecret(WEBHOOK_URL) }),
    () => json(200, webhook),
  ],
];

const FAULTS: readonly [string, () => Scripted][] = [
  ["a 500", () => json(500, { message: `boom ${WEBHOOK_URL}`, ...echo })],
  ["a 401", () => json(401, { code: 50027, message: `${WEBHOOK_TOKEN} invalid`, ...echo })],
  ["a 404 for an unknown webhook", () => json(404, { code: 10015, message: WEBHOOK_URL, ...echo })],
  [
    "a 429",
    () => json(429, { retry_after: 1.5, global: false, message: WEBHOOK_URL }, { "retry-after": "2" }),
  ],
  [
    "a lost connection",
    () => Object.assign(new Error(`socket closed for ${WEBHOOK_URL}`), { name: "TimeoutError" }),
  ],
];

async function captured<T>(run: () => Promise<T> | undefined) {
  const logged: string[] = [];
  const keep = (chunk: unknown) => void logged.push(String(chunk));
  const spies = [
    ...(["log", "info", "warn", "error", "debug"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(keep),
    ),
    ...[process.stdout, process.stderr].map((stream) =>
      vi.spyOn(stream, "write").mockImplementation((chunk) => {
        keep(chunk);
        return true;
      }),
    ),
  ];
  try {
    return { answer: await run(), logged };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

const ROWS = CALLS.flatMap(([call, run, success]) => {
  const replies: [string, Scripted][] = [
    ["a success", success()],
    ...FAULTS.map(([name, fault]): [string, Scripted] => [name, fault()]),
  ];
  return replies.map(([name, reply]) => [call, name, run, reply] as const);
});

const lostAnswers: readonly [string, () => Scripted][] = [
  ["a 5xx", () => json(502, {})],
  ["a lost connection", () => Object.assign(new Error("socket closed"), { name: "TimeoutError" })],
];

const MP4 = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]);

describe("the embed the settings of a post describe", () => {
  const EMPTY = { embed_title: "", embed_text: "", embed_link: "" };
  const FULL = { embed_title: "Release", embed_text: "What is new", embed_link: "https://example.com/?a=1" };
  const EMBED = { title: "Release", description: "What is new", url: "https://example.com/?a=1" };
  const media = { items: [{ mime: "image/png", size: 1, altText: null }], read: async () => ONE_BYTE };
  const ONE_BYTE = { bytes: new Uint8Array([1]), altText: null };

  async function sent(settings: Record<string, string>, more: object = {}, files = false) {
    const { context, seen } = scripted([json(200, message)]);
    const input = { idempotencyKey: "embed-1", text: "hello", account: accountOf(), settings, ...more };
    await adapter.commit(files ? { ...context, media } : context, input);
    return Buffer.from(seen[0]?.body ?? "").toString("utf8");
  }

  it.each([
    ["all three", FULL, [EMBED]],
    ["a title alone", { ...EMPTY, embed_title: "Release" }, [{ title: "Release" }]],
    ["a text alone", { ...EMPTY, embed_text: "What is new" }, [{ description: "What is new" }]],
  ])("is sent with %s", async (_name, settings, embeds) => {
    expect(JSON.parse(await sent(settings)).embeds).toEqual(embeds);
  });

  it("goes in the payload of a send with files", async () => {
    expect(await sent(FULL, {}, true)).toContain(`"embeds":[${JSON.stringify(EMBED)}]`);
  });

  it.each([
    ["every setting is empty", EMPTY, {}],
    ["the message is a part that follows", FULL, { replyToExternalId: MESSAGE_ID }],
  ])("is left out when %s", async (_name, settings, more) => {
    expect(JSON.parse(await sent(settings, more))).not.toHaveProperty("embeds");
  });
});

describe("a send that may have arrived is an unknown outcome, made once", () => {
  it.each(lostAnswers)("of a video, after %s", async (_name, answer) => {
    const { context, seen } = scripted([answer()]);
    const media = {
      items: [{ mime: "video/mp4", size: MP4.length, altText: null }],
      read: async () => ({ bytes: MP4, altText: null }),
    };
    const result = await adapter.commit(
      { ...context, media },
      { idempotencyKey: "video-1", text: "t", account: accountOf() },
    );
    expect(result).toMatchObject({ ok: false, effect: "possible", errorClass: "unknown" });
    expect(seen).toHaveLength(1);
    const sent = Buffer.from(seen[0]?.body as Uint8Array)
      .subarray(0, 600)
      .toString("latin1");
    expect(sent).toContain('filename="file-0.mp4"');
  });

  it.each(lostAnswers)("of a reply part, after %s", async (_name, answer) => {
    const { context, seen } = scripted([answer()]);
    const result = await adapter.commit(context, {
      idempotencyKey: "part-1",
      text: "next",
      account: accountOf(),
      replyToExternalId: MESSAGE_ID,
    });
    expect(result).toMatchObject({ ok: false, effect: "possible", errorClass: "unknown" });
    expect(seen).toHaveLength(1);
  });

  it("takes reply parts, as follow-up messages, and no first comment", () => {
    expect(discordManifest.followUpRoles).toEqual(["thread_reply"]);
  });
});

describe("a final answer to a send says whether the file is the cause", () => {
  const media = {
    items: [{ mime: "video/mp4", size: MP4.length, altText: null }],
    read: async () => ({ bytes: MP4, altText: null }),
  };
  it.each([
    ["a request too large", 413, { code: 40005 }, true, true],
    ["a bare 413", 413, {}, true, true],
    ["the code for a too large request on a 400", 400, { code: 40005 }, true, true],
    ["a form it does not take", 400, { code: 50035 }, true, undefined],
    ["a right the webhook lacks", 403, { code: 50013 }, true, undefined],
    ["a server fault after the send", 502, {}, true, undefined],
    ["a rate limit", 429, { retry_after: 1 }, true, undefined],
    ["a 413 for a post with no file", 413, { code: 40005 }, false, undefined],
  ])("%s", async (_name, status, body, withFile, fileRefused) => {
    const { context } = scripted([json(status, body)]);
    const result = await adapter.commit(withFile ? { ...context, media } : context, {
      idempotencyKey: "refused-1",
      text: "t",
      account: accountOf(),
    });
    expect([result.ok, result.fileRefused]).toEqual([false, fileRefused]);
  });
});

describe("a file refused before anything is sent", () => {
  it("is named as the cause", async () => {
    const { context, seen } = scripted([]);
    const media = {
      items: [{ mime: "video/mp4", size: 100_000_000, altText: null }],
      read: async () => ({ bytes: MP4, altText: null }),
    };
    const result = await adapter.prepare(
      { ...context, media },
      { idempotencyKey: "refused-2", text: "t", account: accountOf(), mediaIds: [] },
    );
    expect([result.ok, result.fileRefused, seen.length]).toEqual([false, true, 0]);
  });
});

// A webhook may have a picture of its own; its address is built from the id and the hash alone.
describe("the webhook's picture", () => {
  const HASH = "0123456789abcdef0123456789abcdef";
  const address = `https://cdn.discordapp.com/avatars/${WEBHOOK_ID}/${HASH}.png?size=256`;
  const answering = (avatar: string | null) => scripted([json(200, { ...webhook, avatar })]).context;
  const connected = async (avatar: string | null) => {
    const secret = new SealedSecret(WEBHOOK_URL);
    const answer = await adapter.connect?.verifySecret?.(answering(avatar), { kind: "webhook_url", secret });
    return answer?.identity?.avatar;
  };
  const checked = async (avatar: string | null) =>
    (await adapter.inspect(answering(avatar), { accessToken: new SealedSecret(WEBHOOK_URL) })).avatar;

  it("is named at the connect and at the check, and said to be none where there is none", async () => {
    expect([await connected(HASH), await checked(HASH)]).toEqual([address, address]);
    expect([await connected(null), await checked(null)]).toEqual([undefined, null]);
  });

  it("takes no hash that would add to the address", async () => {
    expect(await checked("../../../evil")).toBeNull();
  });
});

describe("the webhook URL is in no result, error or log line (floor)", () => {
  it.each(ROWS)("%s with %s", async (_call, name, run, reply) => {
    const { context } = scripted([reply]);
    const { answer, logged } = await captured(() => run(context));
    expect(answer, "the call answered").toBeDefined();
    if (name === "a success") expect(answer?.ok, "a documented answer is accepted").toBe(true);
    const shown = `${inspect(answer, { depth: null })} ${JSON.stringify(answer)} ${logged.join("\n")}`;
    for (const secret of [WEBHOOK_URL, WEBHOOK_TOKEN])
      for (const form of forms(secret)) expect(shown).not.toContain(form);
  });
});
