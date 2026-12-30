import { limitVerdicts } from "@shoutory/provider-sdk/conformance/limits";
import { describe, expect, it } from "vitest";
import { createDiscordAdapter } from "../../src/adapter.js";
import { discordManifest } from "../../src/manifest.js";
import { startDiscordSimulator } from "../../src/simulator.js";
import { accountOf, json, MESSAGE_ID, recorder, scripted } from "../support/webhook.js";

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
    expect(await limitVerdicts(subject(), { text: "hello", media })).toEqual({
      validation: verdict,
      adapter: verdict === "accepted" ? "sent" : "refused",
    });
  });
});

// A fake answers the send, since the simulator takes no body of this size.
const subject = () => ({
  manifest: discordManifest,
  adapter: createDiscordAdapter(),
  context: scripted([json(200, { id: MESSAGE_ID, content: "hello" })]).context,
  account: accountOf(),
});

describe("the text limit counts an emoji once", () => {
  it.each([
    [2000, "accepted"],
    [2001, "refused"],
  ] as const)("%d emoji are %s", async (count, verdict) => {
    const { validation } = await limitVerdicts(subject(), { text: "\u{1F600}".repeat(count), media: [] });
    expect(validation).toBe(verdict);
  });

  it("is what the simulator takes, and it refuses one more in the text or an embed title", async () => {
    const sim = await startDiscordSimulator();
    try {
      const send = (text: string, settings: Record<string, string> = {}) =>
        createDiscordAdapter().commit(recorder(sim).context, {
          idempotencyKey: "emoji-1",
          text,
          settings,
          account: accountOf(sim.urlFor()),
        });
      const emoji = "\u{1F600}";
      expect(await send(emoji.repeat(2000), { embed_title: emoji.repeat(256) })).toMatchObject({ ok: true });
      expect(await send(emoji.repeat(2001))).toMatchObject({ ok: false, providerCode: "50035" });
      expect(await send("hello", { embed_title: emoji.repeat(257) })).toMatchObject({
        providerCode: "50035",
      });
    } finally {
      await sim.close();
    }
  });
});
