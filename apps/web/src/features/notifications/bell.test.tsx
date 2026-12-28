import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  byText,
  callsTo,
  click,
  closeApp,
  json,
  openApp,
  press,
  refusal,
  roleOf,
  settle,
  stubApi,
} from "../../../test/support/app";
import { openCalendar, waitForCards } from "../../../test/support/calendar-api";
import { type FakeEventSource, installEventSource } from "../../../test/support/fake-event-source";

// The bell of the top bar: the count comes from the server, the panel lists the newest items with their next step, a
// mark waits for the server, and a stream that is lost says so with the time of the data on screen.
afterEach(() => {
  vi.useRealTimers();
  closeApp();
});

const COUNT = "/notifications/count";
const SNAPSHOT = "812:812:";
// A page of the list as the server answers it: the rows and the snapshot they were read in.
const pageOf = (rows: unknown[]) => () =>
  json({ data: rows, meta: { next_cursor: null, snapshot: SNAPSHOT } });
const item = (n: number, change: Record<string, unknown> = {}) => ({
  id: `0190a000-0000-7000-8000-00000000c${String(n).padStart(3, "0")}`,
  kind: "approval_requested",
  subject_id: `0190a000-0000-7000-8000-00000000d${String(n).padStart(3, "0")}`,
  level: "requested",
  vars: { post_id: "0190a000-0000-7000-8000-00000000e001" },
  created_at: "2026-12-02T10:00:00.000Z",
  read_at: null,
  ...change,
});
const bell = (host: ParentNode) => host.querySelector<HTMLElement>('[data-testid="bell"]');
const panel = () => document.body.querySelector<HTMLElement>('[role="dialog"]');
const items = () => [...document.body.querySelectorAll<HTMLElement>('[data-testid="notice"]')];
const counted = (unread: number) => () => json({ data: { unread } });

async function open(api: Parameters<typeof stubApi>[0] = {}, locale: "en" | "ar" = "en") {
  const stub = stubApi({ workspaces: roleOf("admin"), ...api });
  const opened = await openApp("/w/w1", locale);
  await settle();
  return { stub, ...opened };
}
async function openPanel(api: Parameters<typeof stubApi>[0] = {}) {
  const opened = await open(api);
  click(bell(opened.host) as HTMLElement);
  await settle();
  return opened;
}

describe("the count on the bell", () => {
  it.each([
    [0, "Notifications"],
    [1, "Notifications 1 unread"],
    [7, "Notifications 7 unread"],
    [99, "Notifications 99 unread"],
    [100, "Notifications 99+ unread"],
    [1234, "Notifications 99+ unread"],
  ])("comes from the server: %i unread is named %s", async (unread, label) => {
    const { host, stub } = await open({ noticeCount: counted(unread) });
    expect(bell(host)?.getAttribute("aria-label")).toBe(label);
    expect(callsTo(stub, "GET", COUNT)).toHaveLength(1);
  });

  it.each([
    ["en", 2, "latn", "2"],
    ["en", 12, "latn", "12"],
    ["en", 99, "latn", "99"],
    ["en", 100, "latn", "99+"],
    ["en", 1234, "latn", "99+"],
    ["ar", 1, "latn", "1"],
    ["ar", 2, "latn", "2"],
    ["ar", 11, "latn", "11"],
    ["ar", 100, "latn", "99+"],
    ["ar", 1234, "arab", "٩٩+"],
  ] as const)(
    "its name holds the text it shows, in order, with a count (%s, %i, %s digits)",
    async (locale, unread, digits, count) => {
      localStorage.setItem("shoutory.digits", digits);
      const { host } = await open({ noticeCount: counted(unread) }, locale);
      // Read left to right in both directions, so the plus stays after the number.
      expect(host.querySelector('[data-testid="bell-count"] [dir="ltr"]')?.textContent).toBe(count);
      const shown = (bell(host)?.textContent ?? "").replace(/\s+/g, " ").trim();
      expect(shown).toContain(count);
      expect(bell(host)?.getAttribute("aria-label")).toContain(shown);
    },
  );

  it("keeps the room of the count before the server has answered, so the bar does not move", async () => {
    const { host } = await open({ noticeCount: () => new Promise<Response>(() => undefined) });
    expect(host.querySelector('[data-testid="bell-count"]')?.textContent).toBe("");
    expect(bell(host)?.getAttribute("aria-label")).toBe("Notifications");
  });

  it("is on a workspace screen only, not on the pages of an organization", async () => {
    stubApi({ workspaces: roleOf("admin") });
    const { host } = await openApp("/o/o1/clients");
    await settle();
    expect(bell(host)).toBeNull();
  });
});

describe("the panel", () => {
  it("lists the newest items, each with its words, its unread cue and its next step", async () => {
    await openPanel({
      noticeList: pageOf([
        item(1),
        item(2, { kind: "operation_failed", level: "failed", vars: { name: "Acme Page", post_id: "p9" } }),
        item(3, { kind: "approval_approved", read_at: "2026-12-02T11:00:00.000Z" }),
      ]),
    });
    const [asked, failed, approved] = items();
    expect(asked?.textContent).toContain("A post needs your approval.");
    expect(asked?.textContent).toContain("Unread");
    expect(asked?.querySelector("a")?.getAttribute("href")).toMatch(/^\/w\/w1\/approvals\/0190a000/);
    expect(failed?.textContent).toMatch(/A post to .*Acme Page.* could not be published\./);
    expect(failed?.querySelector("a")?.getAttribute("href")).toBe("/w/w1/posts/p9");
    expect(approved?.dataset.read).toBe("yes");
    expect(approved?.textContent).not.toContain("Unread");
    expect(approved?.querySelector('[data-testid="notice-read"]')).toBeNull();
  });

  it("says all caught up when there is nothing, and offers the full list", async () => {
    await openPanel();
    expect(document.body.querySelector('[data-testid="bell-empty"]')?.textContent).toBe(
      "You are all caught up",
    );
    expect(document.body.querySelector('[data-testid="bell-all"]')?.getAttribute("href")).toBe(
      "/w/w1/notifications",
    );
  });

  it("says a failed read failed, changes nothing, and reads again on Try again", async () => {
    let failing = true;
    await openPanel({
      noticeList: () =>
        failing ? refusal("internal_error", 500) : json({ data: [item(1)], meta: { next_cursor: null } }),
    });
    expect(panel()?.textContent).toContain("We could not load your notices");
    failing = false;
    click(document.body.querySelector('[data-testid="bell-retry"]') as HTMLElement);
    await settle();
    expect(items()).toHaveLength(1);
  });
});

describe("marking an item read", () => {
  it("waits for the server: the item stays unread and the count stays until it answers, and one press sends one call", async () => {
    let answer: (response: Response) => void = () => undefined;
    const pending = new Promise<Response>((resolve) => {
      answer = resolve;
    });
    let read = false;
    const { stub, host } = await openPanel({
      noticeCount: () => json({ data: { unread: read ? 0 : 1 } }),
      noticeList: () =>
        json({
          data: [item(1, read ? { read_at: "2026-12-02T11:00:00.000Z" } : {})],
          meta: { next_cursor: null },
        }),
      markRead: () => pending,
    });
    const press = () => click(document.body.querySelector('[data-testid="notice-read"]') as HTMLElement);
    press();
    press();
    await settle();
    expect(items()[0]?.dataset.read).toBe("no");
    expect(bell(host)?.getAttribute("aria-label")).toBe("Notifications 1 unread");
    expect(callsTo(stub, "POST", "/read")).toHaveLength(1);
    read = true;
    answer(json({ data: { changed: 1 } }));
    await settle();
    await settle();
    expect(items()[0]?.dataset.read).toBe("yes");
    expect(bell(host)?.getAttribute("aria-label")).toBe("Notifications");
  });

  it("says how many items mark all read changed, and a refusal leaves the list and the count as they were", async () => {
    let refuse = false;
    const { host } = await openPanel({
      noticeCount: counted(2),
      noticeList: pageOf([item(1), item(2)]),
      markAllRead: () => (refuse ? refusal("internal_error", 500) : json({ data: { changed: 2 } })),
    });
    refuse = true;
    click(document.body.querySelector('[data-testid="bell-read-all"]') as HTMLElement);
    await settle();
    expect(panel()?.textContent).toContain("We could not mark your notices as read");
    expect(items()).toHaveLength(2);
    expect(bell(host)?.getAttribute("aria-label")).toBe("Notifications 2 unread");
    refuse = false;
    click(document.body.querySelector('[data-testid="bell-read-all"]') as HTMLElement);
    await settle();
    expect(document.body.querySelector('[data-testid="bell-marked"]')?.textContent).toBe(
      "2 items marked as read",
    );
  });
});

describe("mark all as read", () => {
  it("sends the newest time the panel shows, so a notice that came after it stays unread", async () => {
    const { stub } = await openPanel({
      noticeCount: counted(2),
      noticeList: pageOf([
        item(1, { created_at: "2026-12-02T10:00:00.250Z" }),
        item(2, { created_at: "2026-12-02T09:00:00.000Z" }),
      ]),
    });
    click(document.body.querySelector('[data-testid="bell-read-all"]') as HTMLElement);
    await settle();
    const [call] = callsTo(stub, "POST", "/notifications/read");
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({
      up_to: "2026-12-02T10:00:00.250Z",
      snapshot: SNAPSHOT,
    });
  });

  it("at zero unread says why it does nothing, and sends no call", async () => {
    const { stub } = await openPanel({ noticeCount: counted(0), noticeList: pageOf([item(1)]) });
    const button = document.body.querySelector<HTMLElement>('[data-testid="bell-read-all"]');
    expect(button?.getAttribute("aria-disabled")).toBe("true");
    const reason = document.getElementById(button?.getAttribute("aria-describedby") ?? "");
    expect(reason?.textContent).toBe("You have no unread notifications.");
    click(button as HTMLElement);
    await settle();
    expect(callsTo(stub, "POST", "/notifications/read")).toHaveLength(0);
  });

  it("while the list is not loaded says why it waits", async () => {
    await openPanel({ noticeCount: counted(2), noticeList: () => refusal("internal_error", 500) });
    const button = document.body.querySelector<HTMLElement>('[data-testid="bell-read-all"]');
    expect(button?.getAttribute("aria-disabled")).toBe("true");
    const reason = document.getElementById(button?.getAttribute("aria-describedby") ?? "");
    expect(reason?.textContent).toBe("Your notifications are not loaded yet.");
  });
});

describe("the panel by keyboard", () => {
  it("opens with Enter, holds every control in reading order, marks one read with Enter and closes with Escape back to the bell", async () => {
    const { host, stub } = await open({
      noticeCount: counted(2),
      noticeList: pageOf([item(1), item(2)]),
    });
    const trigger = bell(host) as HTMLElement;
    trigger.focus();
    press(trigger, "Enter");
    await settle();
    expect(panel()?.getAttribute("aria-label")).toBe("Notifications");
    const controls = [...(panel()?.querySelectorAll<HTMLElement>("a, button") ?? [])];
    expect(controls.map((control) => control.dataset.testid ?? "link")).toEqual([
      "link",
      "notice-read",
      "link",
      "notice-read",
      "bell-read-all",
      "bell-all",
    ]);
    expect(controls.every((control) => control.tabIndex >= 0)).toBe(true);
    press(controls[1] as HTMLElement, "Enter");
    await settle();
    expect(callsTo(stub, "POST", `${item(1).id}/read`)).toHaveLength(1);
    press(panel() as HTMLElement, "Escape");
    await settle();
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});

describe("live updates", () => {
  it("a notification of the stream reads the count again, and the new item is announced once", async () => {
    vi.useFakeTimers({
      shouldAdvanceTime: true,
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    const stream = installEventSource();
    let unread = 0;
    const { host, stub } = await open({ noticeCount: () => json({ data: { unread } }) });
    stream.instances[0]?.open();
    expect(host.querySelector('[data-testid="bell-live"]')?.textContent).toBe("");
    unread = 1;
    act(() => stream.instances[0]?.emit("notification.created", { id: "n1", kind: "approval_requested" }));
    await act(async () => void (await vi.advanceTimersByTimeAsync(600)));
    await vi.waitFor(() => expect(callsTo(stub, "GET", COUNT)).toHaveLength(2));
    await settle();
    expect(bell(host)?.getAttribute("aria-label")).toBe("Notifications 1 unread");
    expect(host.querySelector('[data-testid="bell-live"]')?.textContent).toBe("You have a new notification.");
    await act(async () => void (await vi.advanceTimersByTimeAsync(5_000)));
    expect(host.querySelector('[data-testid="bell-live"]')?.textContent).toBe("");
  });

  it("a lost stream shows paused with the time of the data, and recovery takes it away and reads again", async () => {
    const stream = installEventSource();
    const { host, stub } = await open({ noticeList: pageOf([item(1)]) });
    stream.instances[0]?.open();
    click(bell(host) as HTMLElement);
    await settle();
    expect(document.body.querySelector('[data-testid="bell-paused"]')).toBeNull();
    act(() => stream.instances[0]?.fail(true));
    await settle();
    expect(document.body.querySelector('[data-testid="bell-paused"]')?.textContent).toMatch(
      /Live updates paused, showing data as of .*\. Reconnecting\./,
    );
    const before = callsTo(stub, "GET", COUNT).length;
    act(() => {
      const again = stream.instances.at(-1) as FakeEventSource;
      again.open();
      again.emit("reset");
    });
    await settle();
    expect(document.body.querySelector('[data-testid="bell-paused"]')).toBeNull();
    expect(callsTo(stub, "GET", COUNT).length).toBeGreaterThan(before);
  });
});

describe("a stream that is shared, or none at all", () => {
  it("a role with no stream opens none, has no paused state, and reads the count again when the window returns", async () => {
    const stream = installEventSource();
    const { host, stub } = await open({ workspaces: roleOf("nobody") });
    expect(stream.instances).toHaveLength(0);
    const before = callsTo(stub, "GET", COUNT).length;
    act(() => void window.dispatchEvent(new Event("focus")));
    await settle();
    expect(callsTo(stub, "GET", COUNT).length).toBe(before + 1);
    click(bell(host) as HTMLElement);
    await settle();
    expect(document.body.querySelector('[data-testid="bell-paused"]')).toBeNull();
  });

  it("the bell and the calendar share one stream", async () => {
    const { host, stream } = await openCalendar("/w/w1/calendar?view=week&date=2026-12-02");
    await waitForCards();
    expect(bell(host)).not.toBeNull();
    expect(stream.live()).toHaveLength(1);
  });
});

describe("the page of all notifications", () => {
  it("marks one item read from the list and says how many mark all read changed", async () => {
    stubApi({
      workspaces: roleOf("admin"),
      noticeCount: counted(1),
      noticeList: pageOf([item(1)]),
      markAllRead: () => json({ data: { changed: 1 } }),
    });
    const { host } = await openApp("/w/w1/notifications");
    await settle();
    click(byText(host, "button", "Mark all as read"));
    await settle();
    expect(host.querySelector('[data-testid="notices-marked"]')?.textContent).toBe("1 item marked as read");
  });
});
