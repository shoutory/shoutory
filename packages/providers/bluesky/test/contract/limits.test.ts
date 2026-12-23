import { limitVerdicts } from "@shoutory/provider-sdk/conformance/limits";
import { describe, expect, it } from "vitest";
import { createBlueskyAdapter } from "../../src/adapter.js";
import { blueskyManifest } from "../../src/manifest.js";
import { accountOf, makeKeys, network } from "../support/network.js";

// One family emoji is one grapheme of 25 bytes, so the byte limit is passed far under the grapheme limit.
const FAMILY = "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}";

describe("validation and the adapter give one verdict on a limit", () => {
  it.each([
    ["a text of 300 graphemes", "x".repeat(300), "accepted"],
    ["a text over 3000 bytes in 121 graphemes", FAMILY.repeat(121), "refused"],
  ] as const)("%s", async (_name, text, verdict) => {
    const net = await network({ nonces: false });
    const subject = {
      manifest: blueskyManifest,
      adapter: createBlueskyAdapter(),
      context: net.context,
      account: accountOf(makeKeys()),
    };
    expect(await limitVerdicts(subject, { text })).toEqual({
      validation: verdict,
      adapter: verdict === "accepted" ? "sent" : "refused",
    });
  });

  const video = (size: number, durationMs = 1000) => ({
    mime: "video/mp4",
    size,
    altText: null,
    durationMs,
  });

  it.each([
    ["a video at 300 MB", [video(300_000_000)], "accepted"],
    ["a video one byte over 300 MB", [video(300_000_001)], "refused"],
    ["a video of 10 minutes", [video(4, 600_000)], "accepted"],
    ["a video one millisecond over 10 minutes", [video(4, 600_001)], "refused"],
    ["a video beside an image", [video(4), { mime: "image/png", size: 4, altText: null }], "refused"],
    ["a video Bluesky does not take", [{ ...video(4), mime: "video/webm" }], "refused"],
  ] as const)("%s", async (_name, media, verdict) => {
    const net = await network({ nonces: false });
    // The simulator takes no body of this size, so the upload reaches it cut short.
    const fetch: typeof globalThis.fetch = (input, init) =>
      net.context.fetch(
        input,
        String(input).includes("uploadVideo") ? { ...init, body: new Uint8Array(4) } : init,
      );
    const subject = {
      manifest: blueskyManifest,
      adapter: createBlueskyAdapter(),
      context: { ...net.context, fetch },
      account: accountOf(makeKeys()),
    };
    expect(await limitVerdicts(subject, { text: "t", media })).toEqual({
      validation: verdict,
      adapter: verdict === "accepted" ? "sent" : "refused",
    });
  });
});
