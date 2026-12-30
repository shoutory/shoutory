import { describe, expect, it } from "vitest";
import { createPlaceholderMap, IDENTIFIER_FIELDS } from "./placeholders.js";
import { recordingText } from "./record.js";
import type { RecordedExchange } from "./scrubber.js";

const CANARY = 'canary "credential"/value+1';

const ENCODINGS: readonly [string, (value: string) => string][] = [
  ["raw", (value) => value],
  ["percent-encoded", (value) => encodeURIComponent(value)],
  ["lower-case hex", (value) => Buffer.from(value).toString("hex")],
  ["upper-case hex", (value) => Buffer.from(value).toString("hex").toUpperCase()],
  ["base64", (value) => Buffer.from(value).toString("base64")],
  ["base64url", (value) => Buffer.from(value).toString("base64url")],
  ["JSON-escaped", (value) => JSON.stringify(value).slice(1, -1)],
];

const exchangeWith = (text: string): RecordedExchange => ({
  request: { method: "POST", url: "https://host.example/api", headers: {}, body: text },
  response: { status: 200, headers: {}, body: "{}" },
});

describe("the placeholder map", () => {
  it.each(ENCODINGS)("refuses text that still holds a mapped value, %s", (_name, encode) => {
    const map = createPlaceholderMap();
    map.add(CANARY);
    expect(() => map.refuseIfHolding(`before ${encode(CANARY)} after`)).toThrow(/mapped value/);
  });

  it("never puts the mapped value in the refusal", () => {
    const map = createPlaceholderMap();
    map.add(CANARY);
    expect(() => map.refuseIfHolding(CANARY)).toThrow(
      expect.not.objectContaining({ message: expect.stringContaining(CANARY) }),
    );
  });

  it("accepts text that holds no mapped value", () => {
    const map = createPlaceholderMap();
    map.add(CANARY);
    expect(() => map.refuseIfHolding("nothing to see here")).not.toThrow();
  });

  it.each(IDENTIFIER_FIELDS)("maps the value of the identifier field %s as it is seen", (field) => {
    const map = createPlaceholderMap();
    const value = `seen-${field}-value-1`;
    map.learn({ nested: [{ [field]: value }] });
    expect(() => map.refuseIfHolding(`url/${value}/tail`)).toThrow(/mapped value/);
  });
});

describe("what a mapped value may stand in", () => {
  const holding = (value: string) => {
    const map = createPlaceholderMap();
    map.add(value);
    return map;
  };
  const answered = (body: unknown, url = "https://host.example/api") =>
    JSON.stringify({ response: { url, body: JSON.stringify(body) } }, null, 2);

  it.each(["photo", "chat", "message"])("writes a recording when a chat is titled %s", (title) => {
    const sent: RecordedExchange = {
      request: { method: "POST", url: "https://host.example/sendPhoto", headers: {} },
      response: {
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ok: true, result: { chat: { title }, photo: [], message_id: 1 } }),
      },
    };
    expect(() => recordingText("live", [sent], createPlaceholderMap())).not.toThrow();
  });

  it.each([
    ["a body string", answered({ result: { note_of: "seen-mapped-1" } })],
    ["a string of JSON inside a body", answered({ media: JSON.stringify([{ caption: "seen-mapped-1" }]) })],
    ["a URL path", answered({}, "https://host.example/seen-mapped-1/tail")],
  ])("refuses a mapped value in %s", (_where, text) => {
    expect(() => holding("seen-mapped-1").refuseIfHolding(text)).toThrow(/mapped value/);
  });

  it("refuses a key outside the field list without naming it", () => {
    let message = "";
    try {
      holding("seen_account_1").refuseIfHolding(answered({ by: { seen_account_1: 1 } }));
    } catch (error) {
      message = String(error);
    }
    expect(message).toMatch(/mapped value/);
    expect(message).not.toContain("seen_account_1");
  });

  it.each([
    ["a listed key that equals a mapped value", "message_id", { message_id: 0 }],
    ["a listed key that holds one", "chat", { sender_chat: {} }],
    ["an unlisted key that holds none", "seen-mapped-1", { next_year_field: true }],
  ])("accepts %s", (_what, value, body) => {
    expect(() => holding(value).refuseIfHolding(answered(body))).not.toThrow();
  });
});

describe("the profile fields of an answer", () => {
  const PROFILE_FIELDS = [
    "first_name",
    "last_name",
    "title",
    "display_name",
    "displayName",
    "note",
    "avatar",
    "header",
  ];
  const answer = (field: string, value: string): RecordedExchange => ({
    request: { method: "GET", url: "https://host.example/api/me", headers: {} },
    response: { status: 200, headers: {}, body: JSON.stringify({ [field]: value }) },
  });

  it.each(PROFILE_FIELDS)("keeps no value of %s in the recording", (field) => {
    const value = `profile-value-of-${field}`;
    const text = recordingText("simulator", [answer(field, value)], createPlaceholderMap());
    expect(text).not.toContain(value);
  });

  it.each(PROFILE_FIELDS)("refuses a recording that still holds the value of %s", (field) => {
    const value = `profile-echo-of-${field}`;
    const map = createPlaceholderMap();
    map.learn({ [field]: value });
    expect(() => map.refuseIfHolding(`tail ${value}`)).toThrow(/mapped value/);
  });
});

describe("the recording text", () => {
  it.each(["raw", "percent-encoded", "lower-case hex", "base64", "base64url", "JSON-escaped"])(
    "carries no mapped value that an answer echoes, %s",
    (name) => {
      const map = createPlaceholderMap();
      map.add(CANARY);
      const encode = ENCODINGS.find(([label]) => label === name)?.[1] ?? ((value: string) => value);
      const text = recordingText("simulator", [exchangeWith(`echo=${encode(CANARY)}`)], map);
      expect(text).not.toContain(encode(CANARY));
    },
  );

  it("refuses an exchange the sweep cannot clean, before anything is written", () => {
    const map = createPlaceholderMap();
    map.add(CANARY);
    const upper = Buffer.from(CANARY).toString("hex").toUpperCase();
    expect(() => recordingText("simulator", [exchangeWith(`echo=${upper}`)], map)).toThrow(/mapped value/);
  });

  it("adds an identifier an answer returns before any exchange is written", () => {
    const map = createPlaceholderMap();
    const first: RecordedExchange = {
      request: { method: "GET", url: "https://host.example/api/post-id-value-1", headers: {} },
      response: { status: 200, headers: {}, body: "{}" },
    };
    const second: RecordedExchange = {
      request: { method: "POST", url: "https://host.example/api", headers: {} },
      response: { status: 200, headers: {}, body: JSON.stringify({ id: "post-id-value-1" }) },
    };
    const text = recordingText("simulator", [first, second], map);
    expect(text).not.toContain("post-id-value-1");
  });
});

// The answers of core.telegram.org/bots/api (Message, PhotoSize, Video, VideoQuality, Animation, ChatFullInfo;
// read 2026-12-29), with every member that names a file, an album, a person, the bot or the chat.
const PRIVATE: string[] = [];
const own = (value: string) => {
  PRIVATE.push(value);
  return value;
};
const file = (name: string) => ({
  file_id: own(`seen-${name}-file-id`),
  file_unique_id: own(`seen-${name}-unique-id`),
  file_size: 900,
});
const size = (name: string) => ({ ...file(name), width: 90, height: 60 });
const message = (media: object) => ({
  message_id: 41,
  date: 1,
  from: { id: 1, is_bot: true, first_name: own("seen-bot-name"), username: own("seen_bot_username") },
  sender_chat: { id: -100, type: "channel", title: own("seen-sender-title"), username: own("seen_sender") },
  chat: { id: -100, type: "channel", title: own("seen-chat-title") },
  author_signature: own("seen-author-signature"),
  caption: "Conformance run.",
  ...media,
});
const video = (name: string) => ({
  ...file(name),
  width: 96,
  height: 64,
  duration: 1,
  mime_type: "video/mp4",
  thumbnail: size(`${name}-thumbnail`),
});
const FILE_ANSWERS: readonly [string, unknown][] = [
  ["sendPhoto", message({ photo: [size("small-photo"), size("large-photo")] })],
  [
    "sendVideo",
    message({
      video: {
        ...video("video"),
        cover: [size("cover")],
        qualities: [{ ...size("quality"), codec: "h264" }],
      },
    }),
  ],
  ["sendAnimation", message({ animation: video("animation"), document: video("document") })],
  [
    "sendMediaGroup",
    [
      message({ media_group_id: own("seen-media-group-id"), photo: [size("album-photo")] }),
      message({ media_group_id: "seen-media-group-id", video: video("album-video") }),
    ],
  ],
  [
    "getChat",
    {
      id: -100,
      type: "channel",
      invite_link: own("https://t.me/+seen-invite-link"),
      linked_chat_id: own("seen-linked-chat"),
      photo: {
        small_file_id: own("seen-small-chat-photo"),
        small_file_unique_id: own("seen-small-chat-unique"),
        big_file_id: own("seen-big-chat-photo"),
        big_file_unique_id: own("seen-big-chat-unique"),
      },
    },
  ],
];

describe("a Telegram answer about a file", () => {
  it.each(FILE_ANSWERS)("keeps no identifier of the %s answer in the recording", (method, result) => {
    const exchange: RecordedExchange = {
      request: { method: "POST", url: `https://host.example/${method}`, headers: {} },
      response: { status: 200, headers: {}, body: JSON.stringify({ ok: true, result }) },
    };
    const text = recordingText("live", [exchange], createPlaceholderMap());
    expect(PRIVATE.filter((value) => text.includes(value))).toEqual([]);
  });
});
