import { SealedSecret } from "@shoutory/core/crypto";
import { throughTransport } from "@shoutory/provider-sdk/conformance/run";
import { describe, expect, it } from "vitest";
import { createMastodonAdapter } from "./adapter.js";

const account = { accessToken: new SealedSecret("token-for-goldens"), instanceHost: "social.example" };

// The instance, not the adapter, turns text into a status: what the person wrote must arrive as it was written.
describe("the text of a post reaches the instance byte for byte", () => {
  it.each([
    ["Markdown is not rendered", "**bold** _em_ `code`\n- item\n\n> quote"],
    ["a link keeps its query and fragment", "see https://example.com/a?b=1&c=%20d#frag now"],
    ["mentions and hashtags", "hi @user and @other@example.social #tag #وسم"],
    [
      "emoji, a joined sequence and a variation selector",
      "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467} ❤️ :custom:",
    ],
    ["Arabic text with a bidirectional mark and a digit", "مرحبا بالعالم ‏ 123 ١٢٣"],
    ["leading and trailing space and a blank line", "  spaced  \n\n"],
  ])("%s", async (_name, text) => {
    let sent: unknown;
    const fetch: typeof globalThis.fetch = async (_url, init) => {
      sent = JSON.parse(String(init?.body));
      return Response.json({ id: "1090000000000001" });
    };
    const answer = await createMastodonAdapter().commit(
      { fetch: throughTransport(fetch), now: () => new Date("2026-11-27T00:00:00Z") },
      { idempotencyKey: "golden-1", text, account },
    );
    expect(answer.ok).toBe(true);
    expect(sent).toMatchObject({ status: text });
  });
});

describe("a post with files", () => {
  const items = ["image/png", "image/png"].map((mime) => ({ mime, size: 4, altText: null }));
  const media = { items, read: async () => ({ bytes: new Uint8Array(4), altText: null }) };

  // The instance states why in free text, which is never read; its files are refused at upload, before the status.
  it.each([422, 413, 500])("a %i for the status never says that a file is the cause", async (status) => {
    const fetch: typeof globalThis.fetch = async () => Response.json({ error: "x" }, { status });
    const answer = await createMastodonAdapter().commit(
      { fetch: throughTransport(fetch), now: () => new Date("2026-11-27T00:00:00Z"), media },
      { idempotencyKey: "files-2", text: "t", account, mediaIds: ["1", "2"] },
    );
    expect([answer.ok, answer.fileRefused]).toEqual([false, undefined]);
  });

  it.each([
    [422, true],
    [413, true],
    [500, undefined],
  ])("a %i for an upload says whether the file is the cause", async (status, fileRefused) => {
    const fetch: typeof globalThis.fetch = async () => Response.json({ error: "x" }, { status });
    const answer = await createMastodonAdapter().prepare(
      { fetch: throughTransport(fetch), now: () => new Date("2026-11-27T00:00:00Z"), media },
      { idempotencyKey: "files-3", text: "t", account, mediaIds: ["1"] },
    );
    expect([answer.ok, answer.fileRefused]).toEqual([false, fileRefused]);
  });

  it.each([
    ["no uploaded id", undefined],
    ["fewer uploaded ids than files", ["1090000000000002"]],
  ])("is refused with %s, and nothing is sent", async (_name, mediaIds) => {
    let calls = 0;
    const fetch: typeof globalThis.fetch = async () => {
      calls += 1;
      return Response.json({ id: "1090000000000001" });
    };
    const answer = await createMastodonAdapter().commit(
      { fetch: throughTransport(fetch), now: () => new Date("2026-11-27T00:00:00Z"), media },
      { idempotencyKey: "files-1", text: "t", account, ...(mediaIds === undefined ? {} : { mediaIds }) },
    );
    expect(answer).toMatchObject({ ok: false, effect: "none", errorClass: "permanent" });
    expect(calls).toBe(0);
  });
});
