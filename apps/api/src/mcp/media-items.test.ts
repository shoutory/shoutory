import { describe, expect, it } from "vitest";
import { fixHintOf } from "./media-items.js";

describe("the hint of a refused media item", () => {
  it.each([
    ["storage_full", /storage is full/],
    ["too_large", /smaller file/],
    ["unsupported_type", /another format/],
    ["corrupt", /another file/],
    ["heic_unsupported", /JPEG/],
    ["address_not_allowed", /public https address/],
  ])("follows the reason %s", (reason, hint) => {
    expect(fixHintOf(reason)).toMatch(hint);
  });
});
