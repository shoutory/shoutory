import { SealedSecret } from "@shoutory/core/crypto";
import { fitProfile, fittedSize } from "@shoutory/core/media";
import { limitVerdicts } from "@shoutory/provider-sdk/conformance/limits";
import { throughTransport } from "@shoutory/provider-sdk/conformance/run";
import { describe, expect, it } from "vitest";
import { createTelegramAdapter } from "../../src/adapter.js";
import { telegramManifest } from "../../src/manifest.js";

// Every accepted row sends one message. A fake answers it, since the simulator takes no body of this size.
const taken: typeof fetch = async () => Response.json({ ok: true, result: { message_id: 1 } });

const PHOTO = { mime: "image/png", size: 4, altText: null };
const VIDEO = { mime: "video/mp4", size: 4, altText: null, durationMs: 1000 };
const COPY = fitProfile({ mime: "image/png", bytes: 4, width: 6000, height: 4001 }, telegramManifest) ?? "";

describe("validation and the adapter give one verdict on a limit", () => {
  it.each([
    ["a caption at 1024 characters", { text: "x".repeat(1024), media: [PHOTO] }, "accepted"],
    ["a caption over 1024 characters", { text: "x".repeat(1025), media: [PHOTO] }, "refused"],
    ["a text of 1025 characters with no file", { text: "x".repeat(1025) }, "accepted"],
    ["an alt text, which is not sent", { text: "t", media: [{ ...PHOTO, altText: "a cat" }] }, "accepted"],
    [
      "a width and height at 10000",
      { text: "t", media: [{ ...PHOTO, width: 6000, height: 4000 }] },
      "accepted",
    ],
    [
      "a moving picture with width and height over 10000",
      { text: "t", media: [{ ...PHOTO, mime: "image/webp", width: 6000, height: 4001, animated: true }] },
      "refused",
    ],
    // A still picture over it is sent as the smaller copy, which is inside it.
    [
      "the smaller copy of a still picture over 10000",
      { text: "t", media: [{ ...PHOTO, ...fittedSize(6000, 4001, COPY) }] },
      "accepted",
    ],
    ["a ratio of 20", { text: "t", media: [{ ...PHOTO, width: 2000, height: 100 }] }, "accepted"],
    ["a ratio over 20", { text: "t", media: [{ ...PHOTO, width: 2001, height: 100 }] }, "refused"],
    ["a video at 50 MB", { text: "t", media: [{ ...VIDEO, size: 50_000_000 }] }, "accepted"],
    ["a video one byte over 50 MB", { text: "t", media: [{ ...VIDEO, size: 50_000_001 }] }, "refused"],
    ["two videos in one album", { text: "t", media: [VIDEO, VIDEO] }, "refused"],
    ["a GIF beside a photo", { text: "t", media: [{ ...PHOTO, mime: "image/gif" }, PHOTO] }, "refused"],
  ] as const)("%s", async (_name, post, verdict) => {
    const subject = {
      manifest: telegramManifest,
      adapter: createTelegramAdapter(),
      context: { fetch: throughTransport(taken), now: () => new Date("2026-11-27T00:00:00Z") },
      account: { accessToken: new SealedSecret("1:token"), providerAccountId: "-1001234567890" },
    };
    expect(await limitVerdicts(subject, post)).toEqual({
      validation: verdict,
      adapter: verdict === "accepted" ? "sent" : "refused",
    });
  });
});
