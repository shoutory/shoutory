import { limitVerdicts } from "@shoutory/provider-sdk/conformance/limits";
import { describe, expect, it } from "vitest";
import { createDiscordAdapter } from "../../src/adapter.js";
import { discordManifest } from "../../src/manifest.js";
import { accountOf, json, MESSAGE_ID, scripted } from "../support/webhook.js";

const image = (size: number, alt: string | null = null) => ({ mime: "image/png", size, altText: alt });
const video = (size: number) => ({ mime: "video/mp4", size, altText: null, durationMs: 1000 });
const MIB = 1024 * 1024;

describe("validation and the adapter give one verdict on a limit", () => {
  it.each([
    ["an alt text at 1024 characters", [image(4, "a".repeat(1024))], "accepted"],
    ["an alt text over 1024 characters", [image(4, "a".repeat(1025))], "refused"],
    ["two files that together pass the request size", [image(14 * MIB), image(14 * MIB)], "refused"],
    ["a video at 20 MiB", [video(20 * MIB)], "accepted"],
    ["a video one byte over 20 MiB", [video(20 * MIB + 1)], "refused"],
    ["two videos", [video(4), video(4)], "refused"],
    ["ten files", Array.from({ length: 10 }, () => image(4)), "accepted"],
    ["an eleventh file", Array.from({ length: 11 }, () => image(4)), "refused"],
  ] as const)("%s", async (_name, media, verdict) => {
    // A fake answers the send, since the simulator takes no body of this size.
    const subject = {
      manifest: discordManifest,
      adapter: createDiscordAdapter(),
      context: scripted([json(200, { id: MESSAGE_ID, content: "hello" })]).context,
      account: accountOf(),
    };
    expect(await limitVerdicts(subject, { text: "hello", media })).toEqual({
      validation: verdict,
      adapter: verdict === "accepted" ? "sent" : "refused",
    });
  });
});
