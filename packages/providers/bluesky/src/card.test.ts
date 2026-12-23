import type { AdapterContext, CommitInput, MediaReader } from "@shoutory/provider-sdk/adapter";
import { throughTransport } from "@shoutory/provider-sdk/conformance/run";
import { describe, expect, it } from "vitest";
import { accountOf, DID, makeKeys } from "../test/support/network.js";
import { createBlueskyAdapter } from "./adapter.js";

const adapter = createBlueskyAdapter();
const account = accountOf(makeKeys());
const NOW = new Date("2026-11-27T00:00:00Z");
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
const BLOB = { $type: "blob", ref: { $link: "bafythumb1" }, mimeType: "image/png", size: PNG.length };
const card = { uri: "https://a.example/x", title: "A page", description: "" };

const picture: MediaReader = {
  items: [{ mime: "image/png", size: PNG.length, altText: null }],
  read: async () => ({ bytes: PNG, altText: null }),
};

function service(media?: MediaReader) {
  const seen: { url: URL; body: unknown }[] = [];
  const send: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    seen.push({ url, body: init?.body });
    if (url.pathname.endsWith("uploadBlob")) return Response.json({ blob: BLOB });
    const sent = JSON.parse(String(init?.body)) as { rkey: string };
    return Response.json({ uri: `at://${DID}/app.bsky.feed.post/${sent.rkey}`, cid: "bafypost1" });
  };
  const context: AdapterContext = {
    fetch: throughTransport(send),
    now: () => NOW,
    ...(media === undefined ? {} : { media }),
  };
  const embed = () => (JSON.parse(String(seen.at(-1)?.body)) as { record: { embed: unknown } }).record.embed;
  return { context, seen, embed };
}

const input: CommitInput = { idempotencyKey: "card-marker-1", text: "see", account, card };

describe("a post with a link card", () => {
  it("sends the card as it was saved, with its picture as the thumb, and asks no page", async () => {
    const { context, seen, embed } = service(picture);
    const prepared = await adapter.prepare(context, { ...input, mediaIds: [] });
    const ref = prepared.ok ? (prepared.upload?.mediaId ?? "") : "";
    expect(await adapter.commit(context, { ...input, mediaIds: [ref] })).toMatchObject({ ok: true });
    expect(embed()).toEqual({ $type: "app.bsky.embed.external", external: { ...card, thumb: BLOB } });
    expect(seen.map(({ url }) => url.pathname)).toEqual([
      "/xrpc/com.atproto.repo.uploadBlob",
      "/xrpc/com.atproto.repo.createRecord",
    ]);
    expect(new Set(seen.map(({ url }) => url.host)).size).toBe(1);
  });

  it("sends a card without a picture with no thumb", async () => {
    const { context, embed } = service();
    expect(await adapter.commit(context, input)).toMatchObject({ ok: true });
    expect(embed()).toEqual({ $type: "app.bsky.embed.external", external: card });
  });
});
