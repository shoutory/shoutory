import { draftSchema } from "@shoutory/core/content";
import type { TenantTx } from "@shoutory/db/context";
import { builtInManifests, createBuiltInAdapters } from "@shoutory/provider-registry";
import { createRegistry } from "@shoutory/provider-sdk/registry";
import { describe, expect, it } from "vitest";
import { channelProvidersOf } from "../../src/channels/credentials.js";
import { verdictOf } from "../../src/posts/resolve.js";

const CHANNEL = "0192f000-0000-7000-8000-000000000001";

// The one query of a draft with no media and no time that reads a row: the channel and its network.
const tx = {
  query: async (sql: string) => ({
    rows: sql.includes("FROM app.channels") ? [{ id: CHANNEL, provider_id: "discord" }] : [],
  }),
} as unknown as TenantTx;

const providers = channelProvidersOf(createRegistry(builtInManifests), createBuiltInAdapters());

const titled = (title: string) =>
  draftSchema.parse({
    variants: [
      {
        channel_id: CHANNEL,
        locale: null,
        post_type: "text",
        text: "t",
        parts: [],
        settings: { embed_title: title },
        media: [],
      },
    ],
  });

describe("a text setting of a network that counts code points", () => {
  // An emoji is two UTF-16 units, so 129 of them are over 256 by that count.
  it.each([
    ["129 emoji", "😀".repeat(129), true],
    ["256 emoji", "😀".repeat(256), true],
    ["257 emoji", "😀".repeat(257), false],
  ])("judges an embed title of %s by the channel's count", async (_name, title, valid) => {
    const verdict = await verdictOf(tx, CHANNEL, titled(title), providers);
    expect(verdict.valid).toBe(valid);
  });
});
