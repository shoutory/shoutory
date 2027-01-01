import { describe, expect, it } from "vitest";
import { compareExchanges } from "./compare.js";
import type { RecordedExchange } from "./recorded/scrubber.js";

const exchange = (method: string, path: string, status: number, body?: unknown): RecordedExchange => ({
  request: { method, url: `https://host.example${path}`, headers: {} },
  response: { status, headers: {}, ...(body === undefined ? {} : { body: JSON.stringify(body) }) },
});

const POST = exchange("POST", "/posts", 201, { id: "[redacted]", text: "hello", tags: ["a"], n: 1 });

describe("compareExchanges", () => {
  it("passes equal exchanges and a redacted value equal to any string", () => {
    const actual = exchange("POST", "/posts", 201, {
      id: "real-id-1",
      text: "other text",
      tags: ["b"],
      n: 2,
    });
    expect(compareExchanges([POST], [actual])).toEqual([]);
  });

  it("does not compare hosts", () => {
    const actual = { ...POST, request: { ...POST.request, url: "https://other.example/posts" } };
    expect(compareExchanges([POST], [actual])).toEqual([]);
  });

  it.each([
    ["a renamed member", { id: "x", body: "hello", tags: ["a"], n: 1 }],
    ["a removed member", { id: "x", text: "hello", tags: ["a"] }],
    ["a type change", { id: "x", text: "hello", tags: ["a"], n: "1" }],
    ["a type change in a list", { id: "x", text: "hello", tags: [1], n: 1 }],
    ["a redacted string that is now a number", { id: 5, text: "hello", tags: ["a"], n: 1 }],
    ["an empty list", { id: "x", text: "hello", tags: [], n: 1 }],
  ])("fails %s", (_name, body) => {
    expect(compareExchanges([POST], [exchange("POST", "/posts", 201, body)])).not.toEqual([]);
  });
});

// An album answers one message for each of its files, so a member only the second one holds is as much the answer.
describe("compareExchanges and every element of a list", () => {
  const album = (...files: object[]) => exchange("POST", "/album", 200, { result: files });
  const recorded = album({ photo: "p" }, { video: "v" });

  it.each([
    ["another member in the second", album({ photo: "p" }, { document: "v" }), /result\[1\]/],
    ["another type in the second", album({ photo: "p" }, { video: 7 }), /result\[1\]\.video is number/],
  ])("fails %s", (_name, actual, problem) => {
    expect(compareExchanges([recorded], [actual]).join("; ")).toMatch(problem);
  });

  // A server's own data makes a list longer or shorter (its rules, the sizes of a picture).
  it.each([
    ["element by element", album({ photo: "x" }, { video: "y" })],
    ["in the places both hold, when one is shorter", album({ photo: "x" })],
  ])("passes a list that matches %s", (_name, actual) => {
    expect(compareExchanges([recorded], [actual])).toEqual([]);
  });
});

describe("compareExchanges answers and order", () => {
  it("fails a different status and a different error code", () => {
    const failure = exchange("POST", "/posts", 400, { code: "too_long", error: "x" });
    expect(
      compareExchanges([failure], [exchange("POST", "/posts", 422, { code: "too_long", error: "x" })]),
    ).not.toEqual([]);
    expect(
      compareExchanges([failure], [exchange("POST", "/posts", 400, { code: "too_short", error: "x" })]),
    ).not.toEqual([]);
    expect(
      compareExchanges([failure], [exchange("POST", "/posts", 400, { code: "too_long", error: "x" })]),
    ).toEqual([]);
  });

  it.each(["code", "error_code"])(
    "a numeric %s that differs between recording and simulator is a problem",
    (name) => {
      const failure = exchange("POST", "/posts", 404, { [name]: 10008 });
      expect(compareExchanges([failure], [exchange("POST", "/posts", 404, { [name]: 10015 })])).toEqual([
        `exchange 0 body.${name} is another error code`,
      ]);
      expect(compareExchanges([failure], [failure])).toEqual([]);
    },
  );

  it("matches a recorded URL whose host was redacted", () => {
    const at = (url: string): RecordedExchange => ({ ...POST, request: { ...POST.request, url } });
    const recorded = at("https://[redacted]/xrpc/create?repo=[redacted]");
    expect(compareExchanges([recorded], [at("https://pds.example/xrpc/create?repo=x")])).toEqual([]);
    expect(compareExchanges([recorded], [at("https://pds.example/xrpc/delete")])).toEqual([
      "exchange 0 reaches another path",
    ]);
  });

  it("matches in order by method plus path template", () => {
    const get = exchange("GET", "/posts/[redacted]", 200, { id: "[redacted]" });
    const del = exchange("DELETE", "/posts/[redacted]", 200, {});
    const real = [
      exchange("GET", "/posts/abc-1", 200, { id: "abc-1" }),
      exchange("DELETE", "/posts/abc-1", 200, {}),
    ];
    expect(compareExchanges([get, del], real)).toEqual([]);
    expect(compareExchanges([get, del], [...real].reverse())).not.toEqual([]);
    expect(compareExchanges([get, del], [real[0] as RecordedExchange])).not.toEqual([]);
    expect(compareExchanges([get], [exchange("GET", "/media/abc-1", 200, { id: "abc-1" })])).not.toEqual([]);
  });

  it("matches a segment that holds a redacted part", () => {
    const recorded = exchange("GET", "/bot123:[redacted]/getMe", 200, { ok: true });
    expect(
      compareExchanges([recorded], [exchange("GET", "/bot123:abcdef/getMe", 200, { ok: true })]),
    ).toEqual([]);
    expect(
      compareExchanges([recorded], [exchange("GET", "/bot123:abcdef/getChat", 200, { ok: true })]),
    ).not.toEqual([]);
  });
});
