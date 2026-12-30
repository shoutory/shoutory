import { describe, expect, it } from "vitest";
import { provenanceOf } from "./provenance.js";

const ID = "0190a000-0000-7000-8000-000000000001";
const OTHER = "0190a000-0000-7000-8000-000000000002";
const NEW_TEXT = { unchanged: false, source: undefined };
const kept = (level: "some" | "full", ...ids: string[]) => ({
  unchanged: true,
  source: { level, generation_ids: ids },
});

describe("the level of one variant", () => {
  it.each([
    ["every part a kept answer", [ID], true, NEW_TEXT, "full"],
    ["a part that is no answer", [ID], false, NEW_TEXT, "some"],
    ["unchanged text of a full source whose answers are gone", [ID], false, kept("full", ID), "full"],
    ["unchanged text with one of its ids taken out", [ID], false, kept("full", ID, OTHER), "full"],
    ["unchanged text with an id the source did not have", [ID, OTHER], false, kept("full", ID), "some"],
    ["unchanged text of a source that was some", [ID], false, kept("some", ID), "some"],
    [
      "an edited text of a full source",
      [ID],
      false,
      { unchanged: false, source: { level: "full" as const, generation_ids: [ID] } },
      "some",
    ],
  ])("is judged for %s", (_what, ids, everyPart, from, level) => {
    expect(provenanceOf({ ids, everyPart, ...from })).toEqual({ level, generation_ids: ids });
  });

  it("is absent once no id is kept", () => {
    expect(provenanceOf({ ids: [], everyPart: true, ...kept("full", ID) })).toBeUndefined();
  });
});
