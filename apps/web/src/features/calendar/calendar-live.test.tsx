import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { click, closeApp, refusal } from "../../../test/support/app";
import {
  answerOf,
  cardTexts,
  item,
  openCalendar,
  SEEDED,
  waitForCards,
} from "../../../test/support/calendar-api";
import { byId } from "../../../test/support/composer-api";
import { FakeEventSource, installEventSource } from "../../../test/support/fake-event-source";
import { LiveStreamProvider } from "../../live/live-stream";
import { useLiveEvents } from "./use-live-events";

// The live stream of the calendar: it opens first, an event asks for the range again after a short wait, the window coming
// back asks at once, and a stream that is closed or not open says how old the screen is and is tried again.
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  closeApp();
});

const WEEK = "/w/w1/calendar?view=week&date=2026-12-02";
const fakeTimers = () =>
  vi.useFakeTimers({
    shouldAdvanceTime: true,
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
const reads = (calls: unknown[]) => calls.length;
const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

describe("the stream and the reads", () => {
  it("opens before the first read of items", async () => {
    const { stream } = await openCalendar(WEEK);
    await waitForCards();
    expect(stream.log.slice(0, 2)).toEqual(["stream", "read"]);
  });

  it("asks for the range once, 500 ms after the last of several state changes", async () => {
    fakeTimers();
    const { calls, stream } = await openCalendar(WEEK);
    await waitForCards();
    stream.instances[0]?.open();
    const first = reads(calls);
    for (let at = 0; at < 3; at++) {
      stream.instances[0]?.emit("post.state_changed", { post_id: "p", variant_id: "a", state: "published" });
      await advance(200);
    }
    expect(reads(calls)).toBe(first);
    await advance(400);
    await vi.waitFor(() => expect(reads(calls)).toBe(first + 1));
  });

  it("asks at once on a reset, a focus, the network returning and the tab showing again", async () => {
    const { calls, stream } = await openCalendar(WEEK);
    await waitForCards();
    stream.instances[0]?.open();
    const trigger: Array<() => void> = [
      () => stream.instances[0]?.emit("reset"),
      () => window.dispatchEvent(new Event("focus")),
      () => window.dispatchEvent(new Event("online")),
      () => document.dispatchEvent(new Event("visibilitychange")),
    ];
    for (const fire of trigger) {
      const before = reads(calls);
      act(fire);
      await vi.waitFor(() => expect(reads(calls)).toBe(before + 1), { timeout: 3000 });
    }
  });

  it("keeps the cards and shows no loading state while it reads again", async () => {
    const { stream, calls } = await openCalendar(WEEK);
    await waitForCards();
    const before = reads(calls);
    act(() => stream.instances[0]?.emit("reset"));
    await vi.waitFor(() => expect(reads(calls)).toBe(before + 1));
    expect(document.querySelector('[role="status"][aria-busy="true"]')).toBeNull();
    expect(cardTexts()).toContain("Morning launch");
  });
});

describe("a stream that is paused", () => {
  it("says as of when the stream is closed, reads every 30 seconds with a new stream each time, and clears when it opens", async () => {
    fakeTimers();
    const { calls, stream } = await openCalendar(WEEK);
    await waitForCards();
    stream.instances[0]?.open();
    act(() => stream.instances[0]?.fail(true));
    await vi.waitFor(() => expect(byId("calendar-as-of")).not.toBeNull());
    expect(byId("calendar-as-of")?.textContent).toMatch(/as of \d/);
    const [made, before] = [stream.instances.length, reads(calls)];
    await advance(30_000);
    await vi.waitFor(() => expect(stream.instances.length).toBe(made + 1));
    await vi.waitFor(() => expect(reads(calls)).toBeGreaterThan(before));
    act(() => stream.instances.at(-1)?.open());
    await vi.waitFor(() => expect(byId("calendar-as-of")).toBeNull());
  });

  it("says as of when the stream is not open within 10 seconds", async () => {
    fakeTimers();
    const { stream } = await openCalendar(WEEK);
    await waitForCards();
    expect(stream.instances[0]?.readyState).toBe(0);
    expect(byId("calendar-as-of")).toBeNull();
    await advance(10_100);
    await vi.waitFor(() => expect(byId("calendar-as-of")).not.toBeNull());
  });
});

describe("a stream that drops after it was open", () => {
  it("says as of 10 seconds after an open stream drops and the browser is still trying", async () => {
    fakeTimers();
    const { calls, stream } = await openCalendar(WEEK);
    await waitForCards();
    stream.instances[0]?.open();
    act(() => stream.instances[0]?.fail(false));
    // The browser keeps retrying and failing; the count from the first drop is not pushed back.
    for (let at = 0; at < 3; at++) {
      await advance(3_000);
      act(() => stream.instances[0]?.fail(false));
    }
    expect(byId("calendar-as-of")).toBeNull();
    await advance(1_500);
    await vi.waitFor(() => expect(byId("calendar-as-of")).not.toBeNull());
    const before = reads(calls);
    await advance(30_000);
    await vi.waitFor(() => expect(reads(calls)).toBeGreaterThan(before));
  });

  it("shows no banner when the stream is back within 10 seconds of a drop", async () => {
    fakeTimers();
    const { stream } = await openCalendar(WEEK);
    await waitForCards();
    stream.instances[0]?.open();
    act(() => stream.instances[0]?.fail(false));
    await advance(5_000);
    act(() => stream.instances[0]?.open());
    await advance(10_000);
    expect(byId("calendar-as-of")).toBeNull();
  });

  it("goes stale the same way when the network goes away", async () => {
    fakeTimers();
    const { stream } = await openCalendar(WEEK);
    await waitForCards();
    stream.instances[0]?.open();
    act(() => {
      window.dispatchEvent(new Event("offline"));
      stream.instances[0]?.fail(false);
    });
    await advance(10_500);
    await vi.waitFor(() => expect(byId("calendar-as-of")).not.toBeNull());
  });

  it("keeps the items and says as of when a later read fails", async () => {
    let attempts = 0;
    const { stream } = await openCalendar(WEEK, () => {
      attempts += 1;
      return attempts === 1 ? answerOf(SEEDED) : refusal("internal_error", 503);
    });
    await waitForCards();
    act(() => stream.instances[0]?.emit("reset"));
    await vi.waitFor(() => expect(byId("calendar-as-of")).not.toBeNull());
    expect(cardTexts()).toContain("Morning launch");
  });
});

describe("what is announced and what is left open", () => {
  it("announces how many posts changed after a refetch, and nothing for a change of range", async () => {
    let state = "scheduled";
    const { stream } = await openCalendar(WEEK, () =>
      answerOf([item("a", "2026-12-02T09:00:00.000Z", "Morning launch", { state })]),
    );
    await waitForCards();
    expect(byId("calendar-changes")?.textContent).toBe("");
    state = "published";
    act(() => stream.instances[0]?.emit("reset"));
    await vi.waitFor(() => expect(byId("calendar-changes")?.textContent).toContain("1 changed"));
  });

  it("clears the note after it was announced, so the same change is announced again", async () => {
    fakeTimers();
    let state = "scheduled";
    const { stream } = await openCalendar(WEEK, () =>
      answerOf([item("a", "2026-12-02T09:00:00.000Z", "Morning launch", { state })]),
    );
    await waitForCards();
    for (const next of ["published", "failed"]) {
      state = next;
      act(() => stream.instances[0]?.emit("reset"));
      await vi.waitFor(() => expect(byId("calendar-changes")?.textContent).toContain("1 changed"));
      await advance(6_000);
      expect(byId("calendar-changes")?.textContent).toBe("");
    }
  });

  it("does not announce a different week as a change", async () => {
    await openCalendar(WEEK);
    await waitForCards();
    click(byId("calendar-next") as HTMLElement);
    await vi.waitFor(() => expect(byId("calendar-page")).not.toBeNull());
    await act(async () => undefined);
    expect(byId("calendar-changes")?.textContent).toBe("");
  });

  it("keeps the shell's stream when the screen is left, and an event of it no longer reads the calendar", async () => {
    const { calls, stream, router } = await openCalendar(WEEK);
    await waitForCards();
    const shared = stream.instances[0] as FakeEventSource;
    await act(async () => void (await router.navigate("/w/w1/queues")));
    expect(shared.readyState).not.toBe(2);
    expect(stream.live()).toHaveLength(1);
    const before = reads(calls);
    act(() => shared.emit("reset"));
    expect(reads(calls)).toBe(before);
  });

  it("closes the stream when the workspace is left", async () => {
    const { stream, router } = await openCalendar(WEEK);
    await waitForCards();
    const old = stream.instances[0] as FakeEventSource;
    await act(async () => void (await router.navigate("/")));
    expect(old.readyState).toBe(2);
  });
});

function Probe({ workspace }: { workspace: string }) {
  return (
    <LiveStreamProvider workspace={workspace} enabled>
      <Follower />
    </LiveStreamProvider>
  );
}
function Follower() {
  useLiveEvents(() => undefined);
  return null;
}

describe("one stream", () => {
  it("leaves one stream under StrictMode, one more for a workspace switch, and none after unmount", async () => {
    installEventSource();
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () =>
      root.render(
        <StrictMode>
          <Probe workspace="w1" />
        </StrictMode>,
      ),
    );
    expect(FakeEventSource.live()).toHaveLength(1);
    await act(async () =>
      root.render(
        <StrictMode>
          <Probe workspace="w2" />
        </StrictMode>,
      ),
    );
    expect(FakeEventSource.live()).toHaveLength(1);
    expect(FakeEventSource.live()[0]?.url).toContain("/workspaces/w2/events");
    await act(async () => root.unmount());
    expect(FakeEventSource.live()).toHaveLength(0);
  });

  it("opens none for a role that cannot follow the workspace", async () => {
    installEventSource();
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () =>
      root.render(
        <LiveStreamProvider workspace="w1" enabled={false}>
          <Follower />
        </LiveStreamProvider>,
      ),
    );
    expect(FakeEventSource.instances).toHaveLength(0);
    await act(async () => root.unmount());
  });
});
