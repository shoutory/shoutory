import { describe, expect, it } from "vitest";
import {
  mergeUtm,
  pathSegments,
  readPath,
  shortenerAuth,
  shortenerAuthHeader,
  shortenerEndpoint,
  shortenerKey,
  shortenerUrlField,
  shortenText,
  shortUrlOf,
} from "./links.js";

const PRESET = { source: "news letter", medium: "email", campaign: "launch" };
const ADDED = "utm_source=news%20letter&utm_medium=email&utm_campaign=launch";

const MERGES: [string, string, string][] = [
  ["a bare link", "see https://a.example.test/p now", `see https://a.example.test/p?${ADDED} now`],
  ["a bare host", "https://a.example.test", `https://a.example.test?${ADDED}`],
  ["a link with a query", "https://a.example.test/p?x=1", `https://a.example.test/p?x=1&${ADDED}`],
  [
    "other keys keep their order and their bytes",
    "https://a.example.test/p?b=a%20b&a=c+d",
    `https://a.example.test/p?b=a%20b&a=c+d&${ADDED}`,
  ],
  [
    "an existing utm key keeps its value",
    "https://a.example.test/p?utm_source=mine&x=1",
    "https://a.example.test/p?utm_source=mine&x=1&utm_medium=email&utm_campaign=launch",
  ],
  [
    "an existing utm key is matched whatever its case",
    "https://a.example.test/p?UTM_Source=mine",
    "https://a.example.test/p?UTM_Source=mine&utm_medium=email&utm_campaign=launch",
  ],
  [
    "an empty trailing pair does not leave a double separator",
    "https://a.example.test/p?x=1&",
    `https://a.example.test/p?x=1&${ADDED}`,
  ],
  ["a fragment stays at the end", "https://a.example.test/p#top", `https://a.example.test/p?${ADDED}#top`],
  [
    "a percent-encoded path is not decoded",
    "https://a.example.test/a%2Fb%20c",
    `https://a.example.test/a%2Fb%20c?${ADDED}`,
  ],
  [
    "a Markdown link stays closed",
    "[the post](https://a.example.test/p)",
    `[the post](https://a.example.test/p?${ADDED})`,
  ],
  [
    "underscores in the text and the URL stay",
    "my_tag https://a.example.test/a_b_c",
    `my_tag https://a.example.test/a_b_c?${ADDED}`,
  ],
  [
    "a trailing full stop is not part of the link",
    "Go to https://a.example.test/p.",
    `Go to https://a.example.test/p?${ADDED}.`,
  ],
  [
    "Arabic text and the Arabic comma around a link stay",
    "الرابط https://a.example.test/p، شكرا",
    `الرابط https://a.example.test/p?${ADDED}، شكرا`,
  ],
  ["text with no link", "no link here", "no link here"],
  [
    "two links are each merged",
    "https://a.example.test/1 https://b.example.test/2",
    `https://a.example.test/1?${ADDED} https://b.example.test/2?${ADDED}`,
  ],
];

describe("link table: the UTM merge", () => {
  it.each(MERGES)("%s", (_what, text, merged) => {
    expect(mergeUtm(text, PRESET)).toBe(merged);
  });

  it("adds content and term only when the preset has them", () => {
    expect(mergeUtm("https://a.example.test", { ...PRESET, content: "hero", term: null })).toBe(
      `https://a.example.test?${ADDED}&utm_content=hero`,
    );
  });
});

describe("link table: the shortener settings grammar", () => {
  it.each([
    ["an https address", "https://sho.example.test/v1/shorten", true],
    ["an http address", "http://sho.example.test/v1/shorten", false],
    ["userinfo", "https://user:pass@sho.example.test/v1", false],
    ["a user with no password", "https://token@sho.example.test/v1", false],
    ["a query string", "https://sho.example.test/v1?token=abc", false],
    ["an empty query string", "https://sho.example.test/v1?", false],
    ["a fragment", "https://sho.example.test/v1#x", false],
    ["no host", "https:///v1", false],
    ["not an address", "sho.example.test", false],
  ])("the endpoint refuses %s", (_what, value, ok) => {
    expect(shortenerEndpoint.safeParse(value).success).toBe(ok);
  });

  it.each([
    ["long_url", true],
    ["originalURL", true],
    ["1url", false],
    ["a-b", false],
    ["", false],
    ["a".repeat(65), false],
    ["url field", false],
  ])("the body field %j is accepted: %s", (value, ok) => {
    expect(shortenerUrlField.safeParse(value).success).toBe(ok);
  });

  it.each([
    ["a plain key", "shortener-key-plain-1", true],
    ["a key with an inner space", "token abc", true],
    ["a leading space", " abc", false],
    ["a trailing newline", "abc\n", false],
    ["a tab inside", "a\tb", false],
    ["a non-ASCII letter", "kéy", false],
    ["an empty key", "", false],
    ["a key over 512 characters", "a".repeat(513), false],
  ])("the key is trimmed printable ASCII: %s", (_what, value, ok) => {
    expect(shortenerKey.safeParse(value).success).toBe(ok);
  });

  it.each([
    ["authorization", true],
    ["x-api-key", true],
    ["Authorization", false],
    ["cookie", false],
  ])("the auth header %j is accepted: %s", (value, ok) => {
    expect(shortenerAuthHeader.safeParse(value).success).toBe(ok);
  });

  it("authorization is sent as Bearer and x-api-key raw", () => {
    expect(shortenerAuth("authorization", "key-1")).toEqual({ authorization: "Bearer key-1" });
    expect(shortenerAuth("x-api-key", "key-1")).toEqual({ "x-api-key": "key-1" });
  });
});

describe("link table: the response path", () => {
  it.each([
    ["link", ["link"]],
    ["data.attributes.short_link", ["data", "attributes", "short_link"]],
    ["a.b.c.d.e.f.g.h", ["a", "b", "c", "d", "e", "f", "g", "h"]],
    ["__proto__", null],
    ["data.constructor", null],
    ["prototype.x", null],
    ["a.b.c.d.e.f.g.h.i", null],
    ["", null],
    ["a..b", null],
    ["a b", null],
  ])("the path %j gives %j", (path, segments) => {
    expect(pathSegments(path)).toEqual(segments);
  });

  it.each([
    ["an own key", { data: { link: "x" } }, ["data", "link"], "x"],
    ["an array index", { data: ["x"] }, ["data", "0"], "x"],
    ["an inherited key", {}, ["toString"], undefined],
    ["an inherited key of a nested object", { data: {} }, ["data", "hasOwnProperty"], undefined],
    ["a missing key", { data: {} }, ["data", "link"], undefined],
    ["a path through a string", { data: "x" }, ["data", "length"], undefined],
    ["a path through null", { data: null }, ["data", "link"], undefined],
  ])("reads %s", (_what, body, segments, value) => {
    expect(readPath(body, segments)).toBe(value);
  });
});

describe("link table: the short URL an upstream answers", () => {
  it.each([
    ["an https link", "https://sho.example.test/ab12", true],
    ["an http link", "http://sho.example.test/ab12", true],
    ["a number", 12, false],
    ["null", null, false],
    ["an object", { link: "https://sho.example.test/a" }, false],
    ["a javascript link", "javascript:alert(1)", false],
    ["a relative link", "/ab12", false],
    ["a link with a space", "https://sho.example.test/a b", false],
    ["a link with a newline", "https://sho.example.test/a\nb", false],
    ["a link with a control character", "https://sho.example.test/a\u0007b", false],
    ["a link of 2048 characters", `https://s.test/${"a".repeat(2048 - 15)}`, true],
    ["a link of 2049 characters", `https://s.test/${"a".repeat(2049 - 15)}`, false],
  ])("%s is a short URL: %s", (_what, value, ok) => {
    expect(shortUrlOf(value) !== null).toBe(ok);
  });
});

const LONG = "https://example.test/a/very/long/path?x=1";
const SHORT = "https://s.test/ab";
const SHORTS = new Map([[LONG, SHORT]]);
const GRAPHEMES = { unit: "graphemes" } as const;
const FLAT = { unit: "graphemes", urlWeight: 23 } as const;
const OTHER = "https://other.test/x";
const LONGER = new Map([[OTHER, "https://sho.example.test/abcdefgh"]]);

describe("link table: the short URL a text takes", () => {
  it.each([
    ["a shorter link replaces the long one", GRAPHEMES, `Read ${LONG} now`, SHORTS, `Read ${SHORT} now`],
    ["a link the map does not hold stays", GRAPHEMES, `Read ${OTHER} now`, SHORTS, `Read ${OTHER} now`],
    ["a short link that is longer is not used", GRAPHEMES, `Read ${OTHER}`, LONGER, `Read ${OTHER}`],
    ["a flat link weight keeps the long link", FLAT, `Read ${LONG} now`, SHORTS, `Read ${LONG} now`],
    ["every occurrence is replaced", GRAPHEMES, `${LONG} and ${LONG}`, SHORTS, `${SHORT} and ${SHORT}`],
    ["a Markdown link keeps its text", GRAPHEMES, `[t](${LONG})`, SHORTS, `[t](${SHORT})`],
    ["Arabic text around the link is kept", GRAPHEMES, `اقرأ ${LONG}، الآن`, SHORTS, `اقرأ ${SHORT}، الآن`],
  ])("%s", (_what, rule, text, shorts, expected) => {
    expect(shortenText(rule, text, shorts)).toBe(expected);
  });
});
