import { AI_INPUT_LIMITS, AI_PROVIDER_KINDS } from "@shoutory/core/ai";
import { estimateCall } from "@shoutory/core/ai/estimate";
import { describe, expect, it } from "vitest";
import { approvalDb } from "../support/approval-db.js";

const t = approvalDb();

const seed = () =>
  t.rows(
    `SELECT provider_kind, model, input_weight::int AS "inputWeight", output_weight::int AS "outputWeight",
       max_output_tokens AS "maxOutputTokens", price_source, as_of FROM app.ai_model_profiles`,
  );

// The dearest envelope that can be sent: every character of the cap takes three bytes.
const LARGEST = { instruction: "", body: "€".repeat(AI_INPUT_LIMITS.body) };
const ONE_DOLLAR = 1_000_000;

describe("the seeded model profiles", () => {
  it("the largest possible call of every profile costs under US$1", async () => {
    const profiles = await seed();
    expect(profiles.length).toBeGreaterThan(AI_PROVIDER_KINDS.length);
    for (const row of profiles) {
      const estimate = estimateCall(
        {
          model: row.model,
          inputWeight: row.inputWeight,
          outputWeight: row.outputWeight,
          maxOutputTokens: row.maxOutputTokens,
        },
        LARGEST,
      );
      expect(estimate.reserve, `${row.provider_kind} ${row.model}`).toBeLessThan(ONE_DOLLAR);
      expect(row.price_source).not.toBe("");
      expect(row.as_of).toBeTruthy();
    }
  });

  it("holds one fallback for each kind, at least as dear as every model of that kind", async () => {
    const profiles = await seed();
    for (const kind of AI_PROVIDER_KINDS) {
      const own = profiles.filter((row) => row.provider_kind === kind);
      const [fallback, ...more] = own.filter((row) => row.model === null);
      expect(more).toEqual([]);
      for (const row of own) {
        expect(fallback?.inputWeight).toBeGreaterThanOrEqual(row.inputWeight);
        expect(fallback?.outputWeight).toBeGreaterThanOrEqual(row.outputWeight);
      }
    }
  });
});
