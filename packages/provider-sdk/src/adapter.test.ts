import { mediaFits } from "@shoutory/core/media";
import { describe, expect, it } from "vitest";
import { factsOf, type MediaItem } from "./adapter.js";

// A limit on animations lowered after a post was scheduled: only an adapter that knows the file moves can see it.
describe("a moving file the adapter is handed", () => {
  const stated = { value: 1, source: "https://docs.fixture.example/limits", checked: "2026-12-23" };
  const rules = {
    capabilities: ["image" as const],
    limits: { imageMaxBytes: { ...stated, value: 100 }, animatedMaxBytes: { ...stated, value: 10 } },
  };
  const item: MediaItem = { mime: "image/webp", size: 50, altText: null };

  it.each([
    ["moving", { animated: true }, false],
    ["still", {}, true],
  ] as const)("is held to the limit of a %s file", (_name, known, fits) => {
    expect(mediaFits(factsOf({ ...item, ...known }), rules).ok).toBe(fits);
  });
});
