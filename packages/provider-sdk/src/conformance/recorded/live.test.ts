import { describe, expect, it } from "vitest";
import { multipartOf } from "../../multipart.js";
import { liveExchange } from "./live.js";
import { loadRecordedAnswers } from "./loader.js";
import { createPlaceholderMap } from "./placeholders.js";
import { recordingText } from "./record.js";
import type { RecordedExchange } from "./scrubber.js";

interface Given {
  readonly url?: string;
  readonly status?: number;
  readonly request?: string;
  readonly answer?: unknown;
  readonly headers?: Record<string, string>;
}

const exchange = ({ url, status, request, answer, headers }: Given): RecordedExchange => ({
  request: {
    method: "POST",
    url: url ?? "https://host.example/api",
    headers: {},
    ...(request === undefined ? {} : { body: request }),
  },
  response: {
    status: status ?? 200,
    headers: headers ?? {},
    ...(answer === undefined ? {} : { body: typeof answer === "string" ? answer : JSON.stringify(answer) }),
  },
});

const live = (given: Given) => {
  const text = recordingText("live", [exchange(given)], createPlaceholderMap());
  const [made] = loadRecordedAnswers(text).exchanges;
  if (made === undefined) throw new Error("no exchange");
  return { text, made, answer: () => JSON.parse(made.response.body ?? "null") as unknown };
};

// What a real account could answer that names a person, quotes them or leads to them, in each provider's shape.
describe("a live recording", () => {
  it.each([
    ["a message's text", { result: { text: "seen message text" } }, "seen message text"],
    ["a caption", { result: { caption: "seen caption" } }, "seen caption"],
    ["a contact", { result: { contact: { phone_number: "+00 seen phone", vcard: "seen vcard" } } }, "seen"],
    ["a chat's description", { ok: true, result: { description: "seen chat text" } }, "seen chat text"],
    ["a pinned message", { result: { pinned_message: { text: "seen pinned" } } }, "seen pinned"],
    ["a channel admin's signature", { result: { author_signature: "seen signer" } }, "seen signer"],
    ["a three-letter name", { result: { forward_sender_name: "Zed" } }, "Zed"],
    ["a field nobody knows yet", { result: { next_year_field: "seen future" } }, "seen future"],
    ["a Mastodon status", { content: "<p>seen toot</p>", spoiler_text: "seen warning" }, "seen"],
    ["a Mastodon account", { account: { acct: "amy", url: "https://seen.example/@amy" } }, "amy"],
    ["a Discord author", { author: { username: "ann", global_name: "seen global" } }, "seen global"],
    ["a Discord embed", { embeds: [{ title: "seen title", description: "seen words" }] }, "seen"],
    ["a Bluesky record", { value: { text: "seen skeet", description: "seen bio" } }, "seen"],
  ])("keeps no trace of %s", (_name, answer, secret) => {
    expect(live({ answer }).text).not.toContain(secret);
  });

  it("keeps no Arabic name sent as \\u escapes, in either body", () => {
    const escaped = '{"forward_sender_name":"\\u0633\\u0645\\u064a\\u0631"}';
    const { text } = live({ request: escaped, answer: escaped });
    expect(text).not.toContain("سمير");
    expect(text).not.toContain("u0633");
  });
});

describe("what a live recording keeps and drops", () => {
  it("keeps booleans, nulls, keys, lengths and types, and makes every unnamed number zero", () => {
    const answer = {
      parameters: { migrate_to_chat_id: -1009876, retry_after: 7 },
      list: [123, "word", true, null],
      file_size: 900,
    };
    expect(live({ answer }).answer()).toEqual({
      parameters: { migrate_to_chat_id: 0, retry_after: 7 },
      list: [0, "[redacted]", true, null],
      file_size: 900,
    });
  });

  it("keeps the words and figures the comparison and a reader need", () => {
    const answer = {
      type: "channel",
      mime_type: "video/mp4",
      blob: { $type: "blob", mimeType: "image/png", size: 4 },
      status: "administrator",
      visibility: "private",
      version: "4.3.0",
      width: 96,
      height: 64,
      duration: 1,
      code: 50035,
      configuration: { statuses: { max_characters: 500 } },
    };
    expect(live({ answer }).answer()).toEqual(answer);
  });

  it.each(["type", "status", "visibility", "version", "mime_type", "code"])(
    "keeps no sentence under the name %s",
    (name) => {
      expect(live({ answer: { [name]: "seen a whole sentence" }, status: 400 }).text).not.toContain("seen");
    },
  );

  it("keeps no post text under the status a request sends", () => {
    expect(live({ request: JSON.stringify({ status: "member" }) }).text).not.toContain("member");
  });

  it.each([
    ["Telegram", { ok: false, error_code: 400, description: "Bad Request: chat not found" }],
    ["Discord", { code: 50035, message: "Invalid Form Body" }],
    ["Mastodon", { error: "Record not found", error_description: "No such record" }],
    ["Bluesky", { error: "InvalidRequest", message: "Record already exists" }],
  ])("keeps the error texts of a refused %s answer", (_name, answer) => {
    expect(live({ status: 400, answer }).answer()).toEqual(answer);
  });

  it("keeps no error text below the top of a refused answer", () => {
    const answer = { errors: { content: [{ code: "BASE_TYPE_REQUIRED", message: "seen deep text" }] } };
    const made = live({ status: 400, answer });
    expect(made.text).not.toContain("seen deep text");
    expect(made.text).toContain("BASE_TYPE_REQUIRED");
  });
});

describe("the parts of a live exchange outside its JSON", () => {
  it.each(["[binary 1519 bytes]", "[form data]"])("keeps the marker %s of a body", (body) => {
    expect(live({ request: body }).made.request.body).toBe(body);
  });

  it.each(["client_name=seen+app&redirect_uris=https%3A%2F%2Fseen.example", "<html>seen page</html>"])(
    "keeps no text of a body that is not JSON: %s",
    (body) => {
      expect(live({ request: body, answer: body }).text).not.toContain("seen");
    },
  );

  it("keeps the few headers a reader needs and no other value", () => {
    const headers = {
      "content-type": "application/json",
      date: "Sat, 28 Nov 2026 17:39:22 GMT",
      "retry-after": "7",
      "x-ratelimit-remaining": "4",
      "x-served-by": "seen-host",
      link: "<https://seen.example/next>",
      "x-ratelimit-scope": "seen scope",
    };
    expect(live({ headers }).made.response.headers).toEqual({
      "content-type": "application/json",
      date: "Sat, 01 Jan 2000 00:00:00 GMT",
      "retry-after": "7",
      "x-ratelimit-remaining": "4",
      "x-served-by": "[redacted]",
      link: "[redacted]",
      "x-ratelimit-scope": "[redacted]",
    });
  });

  it.each([
    ["a Telegram bot", "https://api.telegram.org/bot4242424242:conformance-token-1/getMe", "4242424242"],
    [
      "a Discord webhook",
      "https://discord.com/api/webhooks/5353535353/conformance-token-1?wait=true",
      "5353535353",
    ],
  ])("takes the id of %s out of the path, though no answer taught it", (_name, url, id) => {
    expect(live({ url, status: 401 }).text).not.toContain(id);
  });
});

// The posts of a live run are public, so the second a call was made at leads to the account.
describe("a time in a live recording", () => {
  it.each([
    ["date", "Thu, 14 Mar 2024 08:12:05 GMT", "Sat, 01 Jan 2000 00:00:00 GMT"],
    ["retry-after", "Thu, 14 Mar 2024 08:12:05 GMT", "Sat, 01 Jan 2000 00:00:00 GMT"],
    ["x-ratelimit-reset", "1710403925", "1000000000"],
    ["x-ratelimit-reset", "1710403925.250", "1000000000.000"],
    ["x-ratelimit-reset", "1710403925250", "1000000000000"],
    ["x-ratelimit-reset", "2024-03-14T08:15:00.512345Z", "2000-01-01T00:00:00.000000Z"],
    ["ratelimit-reset", "1710405600", "1000000000"],
    ["x-ratelimit-reset-after", "1.25", "1.25"],
    ["ratelimit-policy", "3000;w=300", "3000;w=300"],
  ])("keeps the shape of %s %s and not the time", (name, value, kept) => {
    expect(live({ headers: { [name]: value } }).made.response.headers).toEqual({ [name]: kept });
  });

  it.each([
    ["x-ratelimit-reset", "20240314T081500Z"],
    ["ratelimit-reset", "1710403925250123"],
    ["x-ratelimit-reset-after", "1710403925Z"],
  ])("keeps no %s of a shape it does not know: %s", (name, value) => {
    expect(live({ headers: { [name]: value } }).made.response.headers).toEqual({ [name]: "[redacted]" });
  });

  it("keeps no time that the error text of a refused answer states", () => {
    const message = "expired at 2024-03-14T08:15:00Z (1710403925), Thu, 14 Mar 2024 08:12:05 GMT";
    const { made } = live({ status: 400, answer: JSON.stringify({ message }) });
    expect(JSON.parse(made.response.body ?? "")).toEqual({
      message: "expired at 2000-01-01T00:00:00Z (1000000000), Sat, 01 Jan 2000 00:00:00 GMT",
    });
  });
});

describe("the query string of a live exchange", () => {
  it.each([
    [
      "a webhook's thread id",
      "https://discord.com/api/webhooks/5353535353/conformance-token-1?wait=true&thread_id=5454545454",
      "https://discord.com/api/webhooks/[redacted]/[redacted]?wait=true&thread_id=[redacted]",
    ],
    [
      "a record read by its account and key",
      "https://pds.example/xrpc/com.atproto.repo.getRecord?repo=seen-account&collection=app.bsky.feed.post&rkey=seenkey",
      "https://pds.example/xrpc/com.atproto.repo.getRecord?repo=[redacted]&collection=app.bsky.feed.post&rkey=[redacted]",
    ],
    [
      "a delete with its media, a part without a name and an unfit safe value",
      "https://social.example/api/v1/statuses/1?delete_media=true&seen-loose&wait=seen",
      "https://social.example/api/v1/statuses/1?delete_media=true&[redacted]&wait=[redacted]",
    ],
  ])("keeps the parameter names and only the safe values of %s", (_name, url, kept) => {
    expect(live({ url }).made.request.url).toBe(kept);
  });
});

describe("the keys of a live recording", () => {
  // The whole message, so it can quote no key.
  const REFUSAL = new Error("a live recording holds a key that is not a field name");

  const UNFIT = [
    ["a key with a space", ["seen word"]],
    ["a long number", ["5454545454"]],
    ["a number of four digits", ["5454"]],
    ["a DID", ["did:plc:seenaccount"]],
    ["an empty key", [""]],
    ["a locale", ["pt-BR"]],
    ["two unfit keys in one object", ["seen one", "seen two"]],
  ] as const;

  const holding = (keys: readonly string[]) =>
    Object.fromEntries(keys.map((key, index) => [key, `seen value ${index}`]));

  it.each(UNFIT)("writes %s as one placeholder that the loader takes", (_name, keys) => {
    const answered = live({ answer: { result: [holding(keys)] } });
    expect(answered.answer()).toEqual({ result: [{ "[redacted]": "[redacted]" }] });
    const sent = live({ request: JSON.stringify(holding(keys)) });
    expect(sent.made.request.body).toBe('{"[redacted]":"[redacted]"}');
    for (const text of [answered.text, sent.text])
      for (const key of keys) if (key !== "") expect(text).not.toContain(key);
  });

  it("cleans the value of the first unfit key as any other", () => {
    const answer = { "seen one": { size: 4, name: "seen name" }, "seen two": 7 };
    expect(live({ answer }).answer()).toEqual({ "[redacted]": { size: 4, name: "[redacted]" } });
  });

  it.each(UNFIT)("refuses a file that holds %s", (_name, keys) => {
    for (const one of [
      exchange({ answer: holding(keys) }),
      exchange({ request: JSON.stringify(holding(keys)) }),
    ]) {
      const file = JSON.stringify({ origin: "live", exchanges: [one] });
      expect(() => loadRecordedAnswers(file)).toThrow(REFUSAL);
    }
  });

  it("keeps a type, a link, bytes, the errors of a field, an index and the sizes of a picture", () => {
    const answer = {
      $type: null,
      $link: null,
      $bytes: null,
      _errors: [],
      "0": null,
      "999": null,
      "@1x": null,
      "@2x": null,
    };
    expect(live({ answer }).answer()).toEqual(answer);
  });
});

describe("a known private value that is part of a kept text", () => {
  const knowing = (value: string) => {
    const map = createPlaceholderMap();
    map.add(value);
    return { sweep: map.sweep };
  };

  it("still gives a recording of a multipart send, without the value or part of the boundary", () => {
    const { contentType } = multipartOf([{ name: "chat_id", body: "1" }]);
    const sent = exchange({
      request: "[form data]",
      answer: { ok: true, result: { chat: { title: "shout" } } },
    });
    const request = { ...sent.request, headers: { "content-type": contentType } };
    const text = recordingText("live", [{ ...sent, request }], createPlaceholderMap());
    const [made] = loadRecordedAnswers(text).exchanges;
    expect(made?.request.headers).toEqual({ "content-type": "[redacted]" });
    expect(text).not.toContain("shout");
    expect(text).not.toContain(contentType.slice(contentType.indexOf("boundary=shout") + 14));
  });

  it("replaces a kept word of a body as a whole", () => {
    const made = liveExchange(exchange({ answer: { type: "channel" } }), knowing("chan"));
    expect(made.response.body).toBe('{"type":"[redacted]"}');
  });

  it.each([
    [
      "a header",
      "shout",
      { headers: { "content-type": "multipart/form-data; boundary=shoutory-1" } },
      "[redacted]",
    ],
    ["a word of a body", "chan", { answer: { type: "channel" } }, '{\\"type\\":\\"[redacted]\\"}'],
    ["a word of the url path", "shout", { url: "https://host.example/shoutory" }, "/[redacted]ory"],
    ["a kept query value", "true", { url: "https://host.example/api?wait=true" }, "?wait=[redacted]"],
    [
      "the error text of a refused answer, which stays in part",
      "shout",
      { status: 400, answer: { description: "chat shout is closed" } },
      "chat [redacted] is closed",
    ],
  ])("is cleaned the same once and twice in %s", (_name, value, given, kept) => {
    const once = liveExchange(exchange(given), knowing(value));
    expect(JSON.stringify(once)).toContain(kept);
    expect(liveExchange(once, knowing(value))).toEqual(once);
    // The loader cleans again with no value known, and refuses a file that this changes.
    expect(liveExchange(once)).toEqual(once);
  });
});

describe("a live recording file and a simulator one", () => {
  it.each([
    ["a text in a body", { answer: { result: { text: "seen message" } } }],
    ["a number in a body", { answer: { result: { chat: 1234567 } } }],
    ["a header", { headers: { "x-served-by": "seen-host" } }],
    ["a bot id in the path", { url: "https://api.telegram.org/bot4242424242:[redacted]/getMe" }],
    ["a value in the query", { url: "https://host.example/api?thread_id=5454545454" }],
  ])("is refused by the loader when it still holds %s", (_name, given) => {
    const file = JSON.stringify({ origin: "live", exchanges: [exchange(given)] });
    expect(() => loadRecordedAnswers(file)).toThrow(/live recording/);
    expect(() => loadRecordedAnswers(file.replace('"live"', '"simulator"'))).not.toThrow();
  });

  it("leaves a simulator recording as it was", () => {
    const given = { answer: { result: { text: "our own words", date: 1 } } };
    const text = recordingText("simulator", [exchange(given)], createPlaceholderMap());
    expect(text).toContain("our own words");
  });
});
