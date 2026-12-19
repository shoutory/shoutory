import { describe, expect, it } from "vitest";
import { type RequestFingerprint, requestHash } from "./request-hash.js";

const base: RequestFingerprint = {
  method: "POST",
  template: "/api/v1/workspaces/{workspace_id}/queues",
  params: { workspace_id: "w1" },
  query: { a: "1", b: "2" },
  body: { title: "t", nested: { x: 1, y: [1, 2] } },
};
const hex = (fingerprint: RequestFingerprint) => requestHash(fingerprint).toString("hex");

describe("requestHash", () => {
  it.each([
    ["the method", { ...base, method: "DELETE" }],
    ["the route template", { ...base, template: "/api/v1/workspaces/{workspace_id}/rules" }],
    ["a resolved path parameter", { ...base, params: { workspace_id: "w2" } }],
    ["a path parameter that is added", { ...base, params: { workspace_id: "w1", queue_id: "q1" } }],
    ["a query value", { ...base, query: { a: "1", b: "3" } }],
    ["a body value", { ...base, body: { ...(base.body as object), title: "u" } }],
    ["the order of a list in the body", { ...base, body: { title: "t", nested: { x: 1, y: [2, 1] } } }],
  ])("tells a request apart by %s", (_name, other) => {
    expect(hex(other)).not.toBe(hex(base));
  });

  it.each([
    ["the order of the body keys", { ...base, body: { nested: { y: [1, 2], x: 1 }, title: "t" } }],
    ["the order of the query parameters", { ...base, query: { b: "2", a: "1" } }],
    ["the case of the method", { ...base, method: "post" }],
  ])("ignores %s", (_name, other) => {
    expect(hex(other)).toBe(hex(base));
  });

  it.each([
    ["a fraction", 1.5],
    ["an exponent", 1e21],
    ["a number past the safe integers", 2 ** 60],
  ])("hashes a body that holds %s, the same each time and apart from another number", (_name, number) => {
    const body = { amount: number, list: [number] };
    expect(hex({ ...base, body })).toBe(hex({ ...base, body: { list: [number], amount: number } }));
    expect(hex({ ...base, body })).not.toBe(hex({ ...base, body: { amount: 2, list: [2] } }));
  });

  it("answers 32 bytes,and reads a request with no body as one with a null body", () => {
    expect(requestHash(base)).toHaveLength(32);
    expect(hex({ ...base, body: undefined })).toBe(hex({ ...base, body: null }));
  });
});
