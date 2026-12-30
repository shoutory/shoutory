import { describe, expect, it } from "vitest";
import { creditsFor, estimateCall, type ModelProfile, reportedTokens } from "./estimate.js";

const profile: ModelProfile = {
  model: "model-a",
  inputWeight: 1_000,
  outputWeight: 5_000,
  maxOutputTokens: 128_000,
};
const bytes = (text: string) => Buffer.byteLength(text, "utf8");

describe("the estimate of a call", () => {
  it.each([
    ["Arabic", "مرحبا بالعالم"],
    ["emoji", "👨‍👩‍👧 🏴󠁧󠁢󠁳󠁣󠁴󠁿"],
  ])("bounds the input by at least the UTF-8 bytes of the envelope: %s", (_title, body) => {
    const estimate = estimateCall(profile, { instruction: "rewrite", body });
    expect(estimate.inputTokens).toBeGreaterThanOrEqual(bytes("rewrite") + bytes(body));
    expect(estimate.reserve).toBe(
      Math.ceil((estimate.inputTokens * 1_000 + estimate.maxOutputTokens * 5_000) / 1_000),
    );
  });

  it.each([
    ["the purpose's limit", 128_000, 4_000],
    ["the profile's smaller limit", 1_000, 1_000],
  ])("limits the output by %s", (_title, maxOutputTokens, expected) => {
    const estimate = estimateCall({ ...profile, maxOutputTokens }, { instruction: "", body: "x" });
    expect(estimate.maxOutputTokens).toBe(expected);
  });

  it.each([
    ["model-a", false],
    [null, true],
  ])("flags a fallback profile as an unknown model: %s", (model, unknown) => {
    expect(estimateCall({ ...profile, model }, { instruction: "", body: "x" }).unknownModel).toBe(unknown);
  });

  it("rounds credits up", () => {
    expect(creditsFor({ ...profile, inputWeight: 100 }, 1, 0)).toBe(1);
  });

  it.each([
    [0, 0],
    [10_000_000, 10_000_000],
    [10_000_001, null],
    [-1, null],
    [1.5, null],
    [1e18, null],
    [Number.NaN, null],
    [null, null],
  ])("takes a reported count only as a whole number in range: %s", (reported, taken) => {
    expect(reportedTokens(reported)).toBe(taken);
  });
});
