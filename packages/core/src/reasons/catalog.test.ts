import { describe, expect, it } from "vitest";
import { type AttentionEvent, EVENT_CATALOG } from "../events/catalog.js";
import { REASONS, reasonOf } from "./catalog.js";

const ATTENTION_EVENTS = EVENT_CATALOG.filter((entry) => entry.feeds.includes("attention")).map(
  (entry) => entry.name as AttentionEvent,
);

describe("the attention reason catalogue", () => {
  it("holds exactly one reason for each attention event, and no reason for an event outside the list", () => {
    const events = Object.values(REASONS).flatMap((reason) => ("event" in reason ? [reason.event] : []));
    expect([...events].sort()).toEqual([...ATTENTION_EVENTS].sort());
    for (const event of ATTENTION_EVENTS) expect(REASONS[reasonOf(event)].event).toBe(event);
  });

  it.each(ATTENTION_EVENTS)("gives %s a page that fixes it", (event) => {
    expect(REASONS[reasonOf(event)].fix).not.toBeNull();
  });
});
