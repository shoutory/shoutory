import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeApp, json, refusal } from "../../../test/support/app";
import { answerOf, item, openCalendar } from "../../../test/support/calendar-api";
import { byId, type Call } from "../../../test/support/composer-api";
import { ToastRegion } from "../../ui/toast";
import type { GridProps } from "./calendar-grid";

// The grid is drawn by the library, which needs a layout the test browser does not have, so a stand-in keeps the props
// the page gives it and the tests call them as the library would: a drop of an event and a click on an empty cell.
const grid = vi.hoisted(() => ({ props: null as GridProps | null }));
vi.mock("./calendar-grid", async (actual) => ({
  ...(await actual<typeof import("./calendar-grid")>()),
  CalendarGrid: (props: GridProps) => {
    grid.props = props;
    return createElement("div", { "data-testid": "grid-stand-in" });
  },
}));

// The seeded times are in December 2026: the clock starts before them, so no test depends on the day it runs.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-28T10:00:00Z"));
});

// The toast region is a second root on the page. It is unmounted before the page is emptied: a root left behind removes
// its toasts from a body that no longer holds them, and fails the test that is running when a toast closes.
let toastRoot: Root | undefined;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  act(() => toastRoot?.unmount());
  toastRoot = undefined;
  closeApp();
});

const MONTH = "/w/w1/calendar?view=month&date=2026-12-02";
const RESCHEDULE = "posts/post-a/reschedule";
const one = (change: Record<string, unknown> = {}) => [
  item("a", "2026-12-02T09:00:00.000Z", "Morning launch", change),
];
const moved = () =>
  json({ data: { post_id: "post-a", variant_id: "a", due_at: "2026-12-09T09:00:00.000Z", due_tz: "UTC" } });

async function open(answer: (call: Call) => Response | undefined, change: Record<string, unknown> = {}) {
  // The app mounts the toast region once; the page under test is opened without it.
  toastRoot = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => toastRoot?.render(createElement(ToastRegion)));
  const opened = await openCalendar(MONTH, () => answerOf(one(change)), {
    answer: (call) => (call.path === RESCHEDULE ? answer(call) : undefined),
  });
  await vi.waitFor(() => expect(grid.props?.events).toHaveLength(1));
  return opened;
}

const drop = async (start: string) => {
  const revert = vi.fn();
  await act(async () => grid.props?.onDrop?.({ id: "a", start: new Date(start), revert }));
  return revert;
};

describe("a drop on the grid", () => {
  it("sends the new day with the time of day and zone of the post, with a key, and reads the calendar again", async () => {
    const seen: Call[] = [];
    const { calls } = await open((call) => {
      seen.push(call);
      return moved();
    });
    const reads = calls.length;
    const revert = await drop("2026-12-09T00:00:00.000Z");
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]?.body).toEqual({
      variant_id: "a",
      local_due: "2026-12-09T09:00",
      due_tz: "UTC",
      expected_due_at: "2026-12-02T09:00:00.000Z",
    });
    expect(seen[0]?.headers["Idempotency-Key"]).toMatch(/^[0-9a-f-]{36}$/);
    await vi.waitFor(() => expect(calls.length).toBe(reads + 1));
    expect(revert).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(document.body.textContent).toContain("Moved to"));
    expect(byId("move-live")?.textContent).toBe("");
  });

  it.each([
    ["post_in_flight", "being sent right now"],
    ["post_unknown_state", "cannot tell whether this post was published"],
    ["use_edit", "already on the network"],
    ["held_by_restore", "held after a restore"],
  ])("rolls back a drop the server refuses (%s) and says why", async (reason, words) => {
    const { calls } = await open(() => refusal("conflict", 409, { reason }));
    const reads = calls.length;
    const revert = await drop("2026-12-09T00:00:00.000Z");
    await vi.waitFor(() => expect(revert).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain(words));
    expect(calls.length).toBe(reads);
  });

  it.each([
    ["local_time_nonexistent", "does not exist"],
    ["local_time_ambiguous", "happens twice"],
  ])(
    "rolls back a drop on a time that does not work (%s) and opens the dialog with it",
    async (reason, words) => {
      await open(() => refusal("unprocessable_content", 422, { reason }));
      const revert = await drop("2026-12-09T00:00:00.000Z");
      await vi.waitFor(() => expect(revert).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(byId("reschedule-form")).not.toBeNull());
      expect((byId("schedule-when") as HTMLInputElement).value).toBe("2026-12-09T09:00");
      expect(byId("schedule-problem")?.textContent).toContain(words);
    },
  );
});

describe("a drop that cannot be worked out", () => {
  it("rolls back and says that it failed, with nothing unhandled and nothing sent", async () => {
    const { calls } = await open(() => moved());
    const reads = calls.length;
    const revert = await drop("not a date");
    await vi.waitFor(() => expect(revert).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(byId("move-refusal")).not.toBeNull());
    expect(calls.length).toBe(reads);
  });
});

describe("a click on an empty cell", () => {
  it("opens the empty-slot quick view with the ways to use the time", async () => {
    await open(() => moved());
    await act(async () => grid.props?.onEmptyClick?.(new Date("2099-01-01T00:00:00.000Z")));
    await vi.waitFor(() => expect(byId("empty-slot-view")).not.toBeNull());
    expect(byId("empty-slot-new")?.getAttribute("href")).toContain("/w/w1/posts/new?date=");
    expect(byId("empty-slot-queue")?.getAttribute("href")).toBe("/w/w1/queues");
  });
});
