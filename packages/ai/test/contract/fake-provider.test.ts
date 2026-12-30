import { AiError } from "@shoutory/core/ai";
import { describe, expect, it } from "vitest";
import { createFakeAiProvider } from "../../testing/fake-provider.js";

const request = { model: "model-a", instruction: "shorten", body: "text", maxOutputTokens: 100 };

describe("the scripted fake", () => {
  it("answers in the order of its script, records each request and fails once the script is over", async () => {
    const refused = new AiError("rate_limited", 429, "");
    const fake = createFakeAiProvider(["first", refused], ["model-a"]);
    await expect(fake.generateText(request)).resolves.toMatchObject({ text: "first", model: "model-a" });
    await expect(fake.generateText(request)).rejects.toBe(refused);
    await expect(fake.generateText(request)).rejects.toThrow("no scripted answer");
    await expect(fake.listModels()).resolves.toEqual(["model-a"]);
    expect(fake.requests).toEqual([request, request, request]);
  });
});
