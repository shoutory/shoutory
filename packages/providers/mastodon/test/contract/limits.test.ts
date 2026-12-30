import { limitVerdicts } from "@shoutory/provider-sdk/conformance/limits";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMastodonAdapter } from "../../src/adapter.js";
import { mastodonManifest } from "../../src/manifest.js";
import { type MastodonSimulator, startMastodonSimulator } from "../../src/simulator.js";
import { accountOf, recorder } from "../support/instance.js";

let sim: MastodonSimulator;
beforeAll(async () => {
  sim = await startMastodonSimulator({ now: () => new Date() });
});
afterAll(() => sim.close());

const PNG = { mime: "image/png", size: 4, altText: null };
const MP4 = { mime: "video/mp4", size: 4, altText: null };
const warned = (text: number, warning: number) => ({
  text: "x".repeat(text),
  settings: { spoiler_text: "w".repeat(warning) },
});
// 61 characters, which a text counts as 23 and a content warning counts in full.
const LINK = `https://example.test/${"a".repeat(40)}`;

describe("an instance that states no matrix limits", () => {
  it("is read without them, and no pixel limit is made up", async () => {
    sim.reset({ limits: { imageMatrixLimit: null, videoMatrixLimit: null } });
    const read = await createMastodonAdapter().inspect?.(recorder(sim).context, {
      accessToken: accountOf(sim.issueToken()).accessToken,
      instanceHost: "social.example",
    });
    expect(read).toMatchObject({ ok: true, health: "ok" });
    const limits = read?.ok ? read.limits : undefined;
    expect(limits).toMatchObject({ textLength: { value: 500 } });
    expect(limits).not.toHaveProperty("imageMaxPixels");
    expect(limits).not.toHaveProperty("videoMaxPixels");
  });
});

describe("validation and the adapter give one verdict on a limit", () => {
  it.each([
    ["a warning and a text of 500 together", warned(400, 100), "accepted"],
    ["a warning and a text of 501 together", warned(400, 101), "refused"],
    [
      "a link of a warning at its full length",
      { text: "x".repeat(450), settings: { spoiler_text: LINK } },
      "refused",
    ],
    [
      "a part that passes the limit with the warning",
      { ...warned(10, 101), part: "x".repeat(400) },
      "refused",
    ],
    [
      "an alt text over 1500 characters",
      { text: "t", media: [{ ...PNG, altText: "a".repeat(1501) }] },
      "refused",
    ],
    ["two videos", { text: "t", media: [MP4, MP4] }, "refused"],
    ["a video with an image", { text: "t", media: [MP4, PNG] }, "refused"],
  ] as const)("%s", async (_name, post, verdict) => {
    sim.reset();
    const subject = {
      manifest: mastodonManifest,
      adapter: createMastodonAdapter(),
      context: recorder(sim).context,
      account: accountOf(sim.issueToken()),
    };
    expect(await limitVerdicts(subject, post)).toEqual({
      validation: verdict,
      adapter: verdict === "accepted" ? "sent" : "refused",
    });
  });
});
