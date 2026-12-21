import { describe, expect, it } from "vitest";
import { ATTENTION_EVENTS } from "../events/catalog.js";
import { FIX_PAGES, REASONS, reasonOf } from "./catalog.js";

describe("the attention reason catalogue", () => {
  it("holds exactly one reason for each attention event, and no reason for an event outside the list", () => {
    const events = Object.values(REASONS).map((reason) => reason.event);
    expect([...events].sort()).toEqual([...ATTENTION_EVENTS].sort());
    for (const event of ATTENTION_EVENTS) expect(REASONS[reasonOf(event)].event).toBe(event);
  });

  it.each(Object.entries(REASONS))(
    "gives %s a message, a next step and a fix page in English and Arabic",
    (_code, reason) => {
      for (const text of [...Object.values(reason.message), ...Object.values(reason.next_step)]) {
        expect(text.trim().length).toBeGreaterThan(0);
      }
      expect(Object.keys(reason.message).sort()).toEqual(["ar", "en"]);
      expect(Object.keys(reason.next_step).sort()).toEqual(["ar", "en"]);
      expect(FIX_PAGES).toContain(reason.fix);
    },
  );
});
