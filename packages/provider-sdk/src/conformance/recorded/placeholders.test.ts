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
