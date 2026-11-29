import { readFileSync } from "node:fs";
import { blueskyConformance } from "@shoutory/provider-bluesky/conformance";
import { discordConformance } from "@shoutory/provider-discord/conformance";
import { mastodonConformance } from "@shoutory/provider-mastodon/conformance";
import { telegramConformance } from "@shoutory/provider-telegram/conformance";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

describe("what a live run says it verifies and takes as given", () => {
  it.each([
    ["mastodon", mastodonConformance.facts.verifies, /visibility/],
    ["telegram", telegramConformance.facts.verifies, /getChat.*no public username/],
    ["discord", discordConformance.facts.takesAsGiven, /private/],
  ])("%s", (_name, lines, pattern) => {
    expect(lines.some((line) => pattern.test(line))).toBe(true);
  });

  it("states that Bluesky has no private mode", () => {
    expect(blueskyConformance.facts.privateMode).toBe(false);
    for (const conformance of [mastodonConformance, telegramConformance, discordConformance])
      expect(conformance.facts.privateMode).toBe(true);
  });

  it("sends the Mastodon write with the private visibility", () => {
    const recording = JSON.parse(
      read("../../../providers/mastodon/test/contract/recorded/simulator.json"),
    ) as {
      exchanges: { request: { method: string; url: string; body?: string } }[];
    };
    const write = recording.exchanges.find((one) => one.request.url.endsWith("/api/v1/statuses"));
    expect(write?.request.body).toContain("private");
  });
});

describe("the live script", () => {
  const script = read("../../../../scripts/live-conformance.mjs");

  it("reaches the network in live mode through the production egress fetch only", () => {
    expect(script).toContain('fetchFor({ kind: "live", policy })');
    expect(script).not.toMatch(/(^|[^.\w])fetch\(/m);
    expect(script).not.toMatch(/node:https?|undici/);
  });

  it("writes public only through the planner's second yes and takes visibility from an argument", () => {
    expect(script).toContain('publicYes: values["public-yes"]');
    expect(script).toContain("visibility: values.visibility");
  });
});
