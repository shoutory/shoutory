import { expect, vi } from "vitest";
import { json, openApp } from "./app";
import { type Call, type ComposerApi, stubComposerApi } from "./composer-api";
import { installEventSource } from "./fake-event-source";

// The calendar screen over fixed answers: the items of the read, and the calls it made.
export const CHANNEL = "0190a000-0000-7000-8000-0000000000d1";

export const item = (id: string, due: string, excerpt: string, change: Record<string, unknown> = {}) => ({
  variant_id: id,
  post_id: `post-${id}`,
  channel_id: CHANNEL,
  locale: null,
  due_at: due,
  local_due: due.slice(0, 19),
  due_tz: "UTC",
  state: "scheduled",
  hold_reason: null,
  author_kind: "user",
  excerpt,
  labels: [],
  actions: ["move"],
  move_reason: null,
  approval_covers: false,
  ...change,
});

export const SEEDED = [
  item("a", "2026-12-02T09:00:00.000Z", "Morning launch"),
  item("b", "2026-12-02T09:30:00.000Z", "Second post"),
];

export const answerOf = (items: unknown[], truncated = false) => json({ data: { items, truncated } });

type Answer = (call: Call) => Response | Promise<Response> | undefined;

/** Opens the calendar; `answer` sees the calendar's reads (path `calendar`), `others` the rest of the workspace's calls. */
export async function openCalendar(
  path: string,
  answer: Answer = () => answerOf(SEEDED),
  others: ComposerApi = {},
  locale: "en" | "ar" = "en",
) {
  // The route loads the screen on first use; loading it here keeps a slow first import out of the waits that follow.
  await import("../../src/features/calendar/calendar-page");
  const stream = installEventSource();
  const calls: Call[] = [];
  stubComposerApi({
    ...others,
    answer: (call) => {
      if (call.path.startsWith("calendar")) {
        calls.push(call);
        stream.log.push("read");
        return answer(call);
      }
      return others.answer?.(call);
    },
  });
  const opened = await openApp(path, locale);
  return { ...opened, calls, stream };
}

export const cardTexts = () =>
  [...document.querySelectorAll('[data-testid="calendar-card"] p')].map((node) => node.textContent);

export const waitForCards = () =>
  vi.waitFor(() => expect(cardTexts()).toContain("Morning launch"), { timeout: 3000 });
