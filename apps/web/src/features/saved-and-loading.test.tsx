import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { channelPage, click, closeApp, json, openApp, settle } from "../../test/support/app";
import { answerOf, item, openCalendar, waitForCards } from "../../test/support/calendar-api";
import { byId, CHANNELS, stubComposerApi, typeInto } from "../../test/support/composer-api";
import { ToastRegion } from "../ui/toast";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
  closeApp();
});

const press = async (id: string) => {
  await click(byId(id) as HTMLElement);
  await settle();
};

async function reschedule() {
  const moved = () =>
    json({
      data: { post_id: "post-a", variant_id: "a", due_at: "2099-01-01T10:00:00.000Z", due_tz: "UTC" },
    });
  await openCalendar(
    "/w/w1/calendar?view=week&date=2026-12-02",
    () => answerOf([item("a", "2026-12-02T09:00:00.000Z", "Morning launch")]),
    { answer: (call) => (call.path === "posts/post-a/reschedule" ? moved() : undefined) },
  );
  await waitForCards();
  await act(async () => click(byId("calendar-card") as HTMLElement));
  await vi.waitFor(() => expect(byId("quick-reschedule")).not.toBeNull());
  await press("quick-reschedule");
}

const POOL = {
  id: "pool-1",
  queue_id: "queue-1",
  queue_name: "Morning posts",
  min_gap_days: 30,
  version: 3,
  last_fill_at: "2026-11-27T10:00:00.000Z",
  last_fill_status: "ok",
  items: [],
  next_picks: [],
  held_back: [],
};

describe("a saved form and a list on its way", () => {
  it("says what the reschedule form did", async () => {
    // The app mounts the toast region once; the page under test is opened without it.
    const region = createRoot(document.body.appendChild(document.createElement("div")));
    act(() => region.render(createElement(ToastRegion)));
    await reschedule();
    typeInto(byId("schedule-when") as HTMLInputElement, "2099-01-01T10:00");
    await press("reschedule-save");
    await vi.waitFor(() => expect(document.body.textContent).toContain("Moved to"));
    act(() => region.unmount());
  });

  it("says why the reschedule cannot be saved while offline", async () => {
    await reschedule();
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await act(async () => window.dispatchEvent(new Event("offline")));
    const save = byId("reschedule-save") as HTMLElement;
    expect(save.getAttribute("aria-disabled")).toBe("true");
    const said = document.getElementById(save.getAttribute("aria-describedby") ?? "");
    expect(said?.textContent).toBe("You are offline. This needs the server.");
  });

  it("labels the time of an evergreen pool's last fill", async () => {
    stubComposerApi({
      answer: (call) => (call.path === "evergreen-pools" ? json({ data: [POOL] }) : undefined),
    });
    await openApp("/w/w1/evergreen");
    await settle();
    expect(byId("evergreen-status")?.textContent).toContain("Last filled");
  });

  it("does not call the drafts of a recurring post missing while they load", async () => {
    stubComposerApi({
      channelList: () => channelPage(CHANNELS, null, []),
      answer: (call) => {
        if (call.method !== "GET") return undefined;
        if (call.path === "recurrence-rules") return json({ data: [] });
        return call.path === "posts" ? new Promise<Response>(() => undefined) : undefined;
      },
    });
    await openApp("/w/w1/recurring");
    await settle();
    await press("recurring-new");
    expect(byId("recurring-no-drafts")).toBeNull();
    const status = () => byId("recurring-editor")?.querySelector('[role="status"]')?.textContent;
    await vi.waitFor(() => expect(status()).toContain("Loading your drafts"));
  });
});
