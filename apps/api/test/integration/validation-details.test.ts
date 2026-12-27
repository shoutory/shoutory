import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { argsFor, call, keyFor, type McpWorld, startMcpWorld } from "../support/mcp-world.js";
import { bearer, errorOf, idem, postsPath, send, variantOf } from "../support/public-posts-world.js";

// An input that fails its schema is answered with the field's path and one rule of a closed set, on REST and MCP, and
// nothing the caller chose comes back: neither a value nor a key of a record.
const CANARY = "canary-chosen-by-caller-1";
const RULES = ["required", "type", "too_short", "too_long", "not_allowed", "format", "unknown_field"];

let w: McpWorld;
let writer: string;
beforeAll(async () => {
  w = await startMcpWorld();
  writer = (await keyFor(w, ["posts:read", "posts:schedule", "drafts:create", "channels:read"])).key;
}, 120_000);
afterAll(() => w.fx.close());

const post = (body: unknown, headers: Record<string, string> = idem()) =>
  send(w, "POST", postsPath(w.ws), { headers: { ...bearer(writer), ...headers }, body });
const variant = (change: object) => ({ draft: { variants: [{ ...variantOf(w.channel), ...change }] } });

describe("v1 names the field and the rule", () => {
  it.each([
    ["a missing input", () => ({}), "draft", "required"],
    ["a wrong type", () => variant({ text: CANARY.length }), "draft.variants.0.text", "type"],
    [
      "a text in place of an id",
      () => variant({ channel_id: CANARY }),
      "draft.variants.0.channel_id",
      "format",
    ],
    // The free settings are judged as a whole, so the path ends at them.
    [
      "a bad value under a caller's key",
      () => variant({ settings: { [CANARY]: 1.5 } }),
      "draft.variants.0.settings",
      "not_allowed",
    ],
  ])("for %s", async (_case, body, field, rule) => {
    const answer = await post(body());
    const text = await answer.clone().text();
    expect((await errorOf(answer))?.details).toEqual({ target: "json", field, rule });
    expect(text).not.toContain(CANARY);
  });

  it.each([
    ["no key", {}, "idempotency_key_required"],
    ["a key that is too long", { "idempotency-key": "k".repeat(256) }, "idempotency_key_too_long"],
  ])("says which fault an Idempotency-Key has: %s", async (_case, headers, reason) => {
    expect((await errorOf(await post(variant({}), headers)))?.details?.reason).toBe(reason);
  });

  it("states the rules in the public document", () => {
    const document = readFileSync(new URL("../../openapi/v1.json", import.meta.url), "utf8");
    expect(RULES.filter((rule) => !document.includes(rule))).toEqual([]);
  });
});

describe("MCP names the field and the rule", () => {
  it.each([
    ["a missing input", { text: undefined }, "text", "required"],
    ["a wrong type", { text: CANARY.length }, "text", "type"],
    ["a text in place of an id", { channel_ids: [CANARY] }, "channel_ids.0", "format"],
    ["a name the tool does not list", { [CANARY]: true }, "input", "unknown_field"],
  ])("for %s", async (_case, change, field, rule) => {
    const answer = await call(w, writer, "create_draft", {
      ...argsFor("create_draft", w.ws, w.channel),
      ...change,
    });
    expect(answer.error?.message).toContain(field);
    expect(answer.error?.message).toContain(`(${rule})`);
    expect(answer.body).not.toContain(CANARY);
  });

  it.each([
    ["at the top", { [CANARY]: true }, "The input has a field this tool does not list (unknown_field)."],
    [
      "inside a list",
      { settings: [{ channel_id: "0190b8e2-7c1a-7f3e-9a10-2b6c1d4e5f60", values: {}, [CANARY]: true }] },
      "settings.0 has a field this tool does not list (unknown_field).",
    ],
  ])("says in a sentence that a field is not listed, %s", async (_case, change, said) => {
    const args = { ...argsFor("create_draft", w.ws, w.channel), ...change };
    expect((await call(w, writer, "create_draft", args)).error?.message).toContain(said);
  });
});
