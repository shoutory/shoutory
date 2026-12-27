import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { describe, expect, it } from "vitest";
import { discordManifest } from "./manifest.js";

describe("the Discord manifest declares what the docs state, each with its page and date", () => {
  it.each([
    ["textLength", 2000],
    ["imageMaxBytes", 20 * 1024 ** 2],
    ["requestMaxBytes", 25 * 1024 ** 2],
  ])("%s is %d", (name, value) => {
    const limit = discordManifest.limits[name];
    expect(limit?.value).toBe(value);
    expect(limit?.source).toMatch(/^https:\/\/docs\.discord\.com\/developers\//);
    expect(limit?.checked).toBe("2026-11-27");
  });
});

describe("the embed the Discord manifest declares", () => {
  it.each([
    ["embedTitleMax", 256],
    ["embedDescriptionMax", 4096],
    ["embedTextMax", 6000],
  ])("%s of an embed is %d", (name, value) => {
    const limit = discordManifest.limits[name];
    expect(limit?.value).toBe(value);
    expect(limit?.source).toBe(
      "https://docs.discord.com/developers/resources/message#embed-object-embed-limits",
    );
    expect(limit?.checked).toBe("2026-12-27");
  });

  it("declares one embed as three empty settings, and its parts fit the total Discord allows", () => {
    expect(discordManifest.providerDefault).toEqual({ embed_title: "", embed_text: "", embed_link: "" });
    expect(Object.entries(discordManifest.settingsText ?? {})).toEqual([
      ["embed_title", { max: 256 }],
      ["embed_text", { max: 4096 }],
      // Our own bound: the page states none for a URL.
      ["embed_link", { max: 2048, link: true }],
    ]);
    expect(256 + 4096).toBeLessThanOrEqual(discordManifest.limits.embedTextMax?.value ?? 0);
  });
});

describe("what else the Discord manifest declares", () => {
  it("takes ten files in one message", () => {
    expect(discordManifest.limits.mediaMaxCount?.value).toBe(10);
  });

  // The docs say "characters" and never how they are counted; UTF-16 units are the strictest of the rules that count
  // each character at least once for the text a person writes.
  it("counts text in UTF-16 units", () => {
    expect(discordManifest.counting).toEqual({ unit: "utf16" });
  });

  // A webhook cannot reply, so a part arrives as a message of its own and a screen has to say so.
  it("says that a part is sent as a message of its own, not as a reply", () => {
    expect(discordManifest.followUpsAreMessages).toBe(true);
  });

  // The files travel in the call that makes the post, so that call gets the most a stopping worker can wait for.
  it("gives a send with files 100 seconds, inside its lease and its in-flight limit", () => {
    expect(discordManifest.callTimeoutSeconds).toBe(100);
    expect(discordManifest.leaseSeconds.commit).toBeGreaterThan(discordManifest.callTimeoutSeconds);
    expect(discordManifest.maxInFlightSeconds).toBeGreaterThan(discordManifest.callTimeoutSeconds);
  });

  it("is a webhook provider with no read-back, no resend after an unknown send and no absent status", () => {
    expect(manifestSchema.parse(discordManifest)).toMatchObject({
      auth: { method: "webhook_url" },
      readBackMode: "E",
      retrySafety: { commit: "never" },
      idempotency: { mechanism: "none" },
      absentAnswers: [],
      egressHosts: ["discord.com", "discordapp.com"],
    });
  });
});
