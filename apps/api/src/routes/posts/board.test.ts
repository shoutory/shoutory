import { describe, expect, it } from "vitest";
import { isRefusedRequest } from "./board.js";

// The one error a board read answers with a card that has no approval facts: the definer saying the request is not
// there. The errors below are the shapes the database sends, as the integration tests of the definer show them.
describe("which error drops the approval facts of a card", () => {
  it.each([
    [
      "the definer's own refusal for a request that is gone",
      { code: "42501", message: "approval: refused" },
      true,
    ],
    [
      "a row-security refusal, which is also 42501",
      { code: "42501", message: "permission denied for table x" },
      false,
    ],
    ["another definer's refusal", { code: "42501", message: "post: refused" }, false],
    [
      "a bad value inside the definer",
      { code: "22P02", message: "invalid input syntax for type integer" },
      false,
    ],
    ["a dropped connection", new Error("Connection terminated unexpectedly"), false],
    ["something that is not an error", "approval: refused", false],
  ])("%s", (_what, error, dropped) => {
    expect(isRefusedRequest(error)).toBe(dropped);
  });
});
