import { describe, expect, it } from "vitest";
import { item } from "../../../../test/support/calendar-api";
import { dropAllowed, droppedLocal, eventOf } from "./drop-target";

// A post due at 09:00 in Berlin on 2026-12-02, seen from a viewer in New York.
const post = item("a", "2026-12-02T08:00:00.000Z", "Launch", {
  local_due: "2026-12-02T09:00",
  due_tz: "Europe/Berlin",
});
const at = (iso: string) => new Date(iso);

describe("where a drop puts the post", () => {
  it.each([
    // A day cell keeps the post's own time of day and zone, on the cell's date in the viewer's zone.
    [
      "a day cell in the month view",
      "month",
      "2026-12-10T05:00:00.000Z",
      "2026-12-10T09:00",
      "Europe/Berlin",
    ],
    [
      "a day cell late in the evening of the viewer",
      "month",
      "2026-12-11T03:30:00.000Z",
      "2026-12-10T09:00",
      "Europe/Berlin",
    ],
    // A time slot is an instant in the viewer's zone, written as the wall time of the post's zone.
    ["a time slot in the week view", "week", "2026-12-10T15:30:00.000Z", "2026-12-10T16:30", "Europe/Berlin"],
    ["a time slot in the day view", "day", "2026-12-10T01:00:00.000Z", "2026-12-10T02:00", "Europe/Berlin"],
  ])("%s", (_name, view, start, local, zone) => {
    expect(
      droppedLocal({
        view: view as "month" | "week" | "day",
        start: at(start),
        viewerZone: "America/New_York",
        item: post,
      }),
    ).toEqual({ local, zone });
  });
});

describe("whether a drop may land", () => {
  it.each([
    ["a time ahead", "2026-12-02T10:00:01.000Z", true],
    ["the present", "2026-12-02T10:00:00.000Z", false],
    ["a time that has passed", "2026-12-01T10:00:00.000Z", false],
  ])("%s", (_name, start, allowed) => {
    expect(dropAllowed(at(start), at("2026-12-02T10:00:00.000Z"))).toBe(allowed);
  });
});

describe("which events can be dragged", () => {
  it.each([
    ["the server lists move", {}, true],
    ["the server does not list move", { actions: [] }, false],
  ])("%s: draggable is %s", (_name, change, draggable) => {
    expect(eventOf(item("a", "2026-12-02T09:00:00.000Z", "Launch", change), "UTC").editable).toBe(draggable);
  });
});

// A post has no length of its own; the grid gives a card an hour, and an hour that crosses midnight draws the card in
// two day columns, so the card ends at midnight of the viewer's day instead.
describe("the card of a post near midnight stays in its own day", () => {
  it.each([
    ["well before midnight", "UTC", "2026-12-07T10:00:00.000Z", "2026-12-07T11:00:00.000Z"],
    ["twenty minutes before midnight", "UTC", "2026-12-07T23:20:00.000Z", "2026-12-08T00:00:00.000Z"],
    ["an hour before midnight", "UTC", "2026-12-07T23:00:00.000Z", "2026-12-08T00:00:00.000Z"],
    [
      "half past eleven in a zone ahead of UTC",
      "Pacific/Chatham",
      "2026-12-07T09:45:00.000Z",
      "2026-12-07T10:15:00.000Z",
    ],
    [
      "half past eleven in a zone behind UTC",
      "America/New_York",
      "2026-12-08T04:30:00.000Z",
      "2026-12-08T05:00:00.000Z",
    ],
    [
      "half past ten in a zone behind UTC",
      "America/New_York",
      "2026-12-08T03:30:00.000Z",
      "2026-12-08T04:30:00.000Z",
    ],
  ])("%s: in %s it starts at %s and ends at %s", (_name, zone, start, end) => {
    expect(eventOf(item("a", start, "Launch", {}), zone)).toMatchObject({ start, end });
  });
});
