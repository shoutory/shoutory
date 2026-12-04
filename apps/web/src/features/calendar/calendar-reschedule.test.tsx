import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { click, closeApp, json, press, refusal } from "../../../test/support/app";
import { answerOf, cardTexts, item, openCalendar, waitForCards } from "../../../test/support/calendar-api";
import { allById, byId, type Call, typeInto } from "../../../test/support/composer-api";

// The quick view of a target and the move from it: the server's actions decide the buttons, a refusal shows its reason and
// changes nothing, and the old time stays until the server answers.
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  closeApp();
});

const WEEK = "/w/w1/calendar?view=week&date=2026-12-02";
const SCHEDULE = "posts/post-a/reschedule";
// An answer is read once, so each call gets its own.
const moved = () =>
  json({
    data: { post_id: "post-a", variant_id: "a", due_at: "2099-01-01T10:00:00.000Z", due_tz: "UTC" },
  });

const one = (change: Record<string, unknown> = {}) => [
  item("a", "2026-12-02T09:00:00.000Z", "Morning launch", change),
];

async function openQuick(items: unknown[], others: Parameters<typeof openCalendar>[2] = {}) {
  const opened = await openCalendar(WEEK, () => answerOf(items), others);
  await waitForCards();
  click(byId("calendar-card") as HTMLElement);
  await vi.waitFor(() => expect(byId("quick-view")).not.toBeNull());
  return opened;
}

const reschedule = () => byId("quick-reschedule");

describe("the quick view", () => {
  it("opens on an item and offers Reschedule, the post, and nothing that the server did not list", async () => {
    await openQuick(one());
    expect(reschedule()).not.toBeNull();
    expect(byId("quick-open")?.getAttribute("href")).toBe("/w/w1/posts/post-a");
    expect([byId("quick-cancel"), byId("quick-resolve")]).toEqual([null, null]);
  });

  it("links Cancel and Resolve to the post page when the server lists them", async () => {
    await openQuick(one({ actions: ["move", "cancel", "resolve"] }));
    expect(byId("quick-cancel")?.getAttribute("href")).toBe("/w/w1/posts/post-a");
    expect(byId("quick-resolve")?.getAttribute("href")).toBe("/w/w1/posts/post-a");
  });

  it.each([["a viewer, whose list has no move", { actions: [] }]])(
    "offers no Reschedule for %s",
    async (_name, change) => {
      await openQuick(one(change));
      expect(reschedule()).toBeNull();
    },
  );

  it.each([
    ["post_published", "already published"],
    ["post_in_flight", "being sent right now"],
    ["post_unknown_state", "could not confirm"],
  ])("says why a post cannot be moved: %s", async (reason, words) => {
    await openQuick(one({ actions: [], move_reason: reason }));
    expect(byId("quick-move-reason")?.textContent).toContain(words);
    expect(reschedule()).toBeNull();
  });

  it("gives focus back to the item when it closes", async () => {
    await openCalendar(WEEK);
    await waitForCards();
    const card = byId("calendar-card") as HTMLElement;
    const event = card.closest<HTMLElement>("[tabindex]");
    event?.focus();
    click(card);
    await vi.waitFor(() => expect(byId("quick-view")).not.toBeNull());
    press(document.querySelector('[role="dialog"]') as Element, "Escape");
    await vi.waitFor(() => expect(byId("quick-view")).toBeNull());
    expect(document.activeElement).toBe(event);
  });
});

const open = (others: Parameters<typeof openCalendar>[2]) => openQuick(one(), others);
const enter = (value: string) => {
  click(reschedule() as HTMLElement);
  typeInto(byId("schedule-when") as HTMLInputElement, value);
};

describe("rescheduling from the quick view", () => {
  it("keeps the old time and shows busy until the server answers, then closes and reads the calendar again", async () => {
    let release: (answer: Response) => void = () => undefined;
    const held = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const { calls } = await open({ answer: (call) => (call.path === SCHEDULE ? held : undefined) });
    const reads = calls.length;
    click(reschedule() as HTMLElement);
    await vi.waitFor(() => expect(byId("schedule-when")).not.toBeNull());
    expect((byId("schedule-when") as HTMLInputElement).value).toBe("2026-12-02T09:00");
    typeInto(byId("schedule-when") as HTMLInputElement, "2099-01-01T10:00");
    click(byId("reschedule-save") as HTMLElement);
    await vi.waitFor(() => expect(byId("reschedule-save")?.getAttribute("aria-busy")).toBe("true"));
    expect(cardTexts()).toContain("Morning launch");
    await act(async () => release(moved()));
    await vi.waitFor(() => expect(byId("quick-view")).toBeNull());
    expect(calls.length).toBe(reads + 1);
  });

  it("sends the new time for this target only, in its own zone, with a key", async () => {
    const seen: Call[] = [];
    await open({
      answer: (call) => {
        if (call.path !== SCHEDULE) return undefined;
        seen.push(call);
        return moved();
      },
    });
    enter("2099-01-01T10:00");
    click(byId("reschedule-save") as HTMLElement);
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]?.body).toEqual({
      variant_id: "a",
      local_due: "2099-01-01T10:00",
      due_tz: "UTC",
      expected_due_at: "2026-12-02T09:00:00.000Z",
    });
    expect(seen[0]?.headers["Idempotency-Key"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("names a time that has passed at the field and sends nothing", async () => {
    const seen: Call[] = [];
    await open({
      answer: (call) => {
        if (call.path === SCHEDULE) seen.push(call);
        return undefined;
      },
    });
    enter("2020-01-01T10:00");
    click(byId("reschedule-save") as HTMLElement);
    await vi.waitFor(() => expect(document.body.textContent).toContain("That time has passed"));
    expect(seen).toEqual([]);
  });
});

describe("a post an approval covers", () => {
  it.each([
    ["a policy covers it", { approval_covers: true, state: "needs_approval" }, true],
    ["no policy covers it", { approval_covers: false }, false],
  ])("when %s, the form says so and the confirmation is sent only then", async (_name, change, covered) => {
    const seen: Call[] = [];
    await openQuick(one(change), {
      answer: (call) => {
        if (call.path !== SCHEDULE) return undefined;
        seen.push(call);
        return moved();
      },
    });
    click(reschedule() as HTMLElement);
    await vi.waitFor(() => expect(byId("schedule-when")).not.toBeNull());
    expect(byId("reschedule-approval-note") !== null).toBe(covered);
    typeInto(byId("schedule-when") as HTMLInputElement, "2099-01-01T10:00");
    click(byId("reschedule-save") as HTMLElement);
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect("confirm_approval_reset" in ((seen[0]?.body ?? {}) as object)).toBe(covered);
  });
});

describe("a refused move", () => {
  it.each([
    ["post_in_flight", 409, "This channel is being posted right now"],
    ["use_edit", 409, "This post is already live"],
    ["channel_not_connected", 409, "A channel needs to be reconnected"],
    ["post_archived", 409, "This post is archived"],
    ["version_changed", 409, "This post changed while you were looking"],
  ])(
    "shows the reason of a refusal (%s) in words, keeps the old time and reads nothing again",
    async (reason, status, words) => {
      const { calls } = await open({
        answer: (call) => (call.path === SCHEDULE ? refusal("conflict", status, { reason }) : undefined),
      });
      const reads = calls.length;
      enter("2099-01-01T10:00");
      click(byId("reschedule-save") as HTMLElement);
      await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain(words));
      expect(document.body.textContent).not.toContain(reason);
      expect(byId("reschedule-form")).not.toBeNull();
      expect(calls.length).toBe(reads);
      expect(allById("calendar-card")[0]?.textContent).toContain("Morning launch");
    },
  );

  it("goes back to the quick view on Cancel with nothing sent", async () => {
    const seen: Call[] = [];
    await open({
      answer: (call) => {
        if (call.path === SCHEDULE) seen.push(call);
        return undefined;
      },
    });
    click(reschedule() as HTMLElement);
    click(byId("reschedule-cancel") as HTMLElement);
    await vi.waitFor(() => expect(byId("quick-view")).not.toBeNull());
    expect(seen).toEqual([]);
  });
});
