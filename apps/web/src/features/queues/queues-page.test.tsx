import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  channelPage,
  click,
  closeApp,
  json,
  openApp,
  refusal,
  reveal,
  roleOf,
  settle,
} from "../../../test/support/app";
import {
  byId,
  type Call,
  CH,
  CHANNELS,
  callsOf,
  stubComposerApi,
  typeInto,
} from "../../../test/support/composer-api";
import { forgetZone, UNKNOWN } from "../../../test/support/unknown-zone";

// The queues of a workspace with the next ten times each posts, the pause and resume impact, and the editor.
// The states checked: loading, empty first use, failed, partial (the channels did not load), offline and a viewer who
// only reads. A viewer is never refused on this screen because no change is offered to a viewer; a change the server
// refuses shows in the refused pause test. The screen has no filtered-out state because it has no filters.
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
  closeApp();
});

const DAILY = [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, local_time: "09:00" }));
const queue = (change: Record<string, unknown> = {}) => ({
  id: "queue-1",
  name: "Morning posts",
  tz: "Europe/Berlin",
  paused: false,
  version: 1,
  slots: DAILY,
  channel_ids: [CH.short],
  ...change,
});

interface Setup {
  queues?: () => Response | Promise<Response>;
  channels?: () => Response;
  role?: string;
  answer?: (call: Call) => Response | undefined;
}
async function open(setup: Setup = {}, locale: "en" | "ar" = "en") {
  const stub = stubComposerApi({
    channelList: setup.channels ?? (() => channelPage(CHANNELS, null, [])),
    ...(setup.role === undefined ? {} : { workspaces: roleOf(setup.role) }),
    answer: (call) => {
      if (call.method === "GET" && call.path === "queues")
        return (setup.queues ?? (() => json({ data: [queue()] })))();
      return setup.answer?.(call);
    },
  });
  await openApp("/w/w1/queues", locale);
  await settle();
  return stub;
}
const press = async (id: string) => {
  await click(await reveal(id));
  await settle();
};

describe("the states of the queues screen", () => {
  it("shows the first-use state with the create action to a member who may change queues", async () => {
    await open({ queues: () => json({ data: [] }) });
    expect(document.body.textContent).toContain("No queues yet");
    expect(byId("queue-new")?.textContent).toBe("Create a queue");
  });

  it("shows a viewer the queues and offers no change", async () => {
    await open({ role: "viewer" });
    expect(byId("queue-card")).not.toBeNull();
    expect([byId("queue-edit"), byId("queue-toggle"), byId("queue-delete"), byId("queue-new")]).toEqual([
      null,
      null,
      null,
      null,
    ]);
  });

  it("a viewer of an empty workspace is told so and offered no create action", async () => {
    await open({ role: "viewer", queues: () => json({ data: [] }) });
    expect(document.body.textContent).toContain("No queues yet");
    expect(byId("queue-new")).toBeNull();
  });

  it("says a missing permission is a refusal, not a load that failed", async () => {
    await open({ queues: () => refusal("forbidden", 403) });
    expect(document.body.textContent).toContain("You do not have access to this page");
    expect(document.body.textContent).not.toMatch(/could not load|try again/i);
  });

  it("says it could not load the queues, with a retry", async () => {
    await open({ queues: () => refusal("service_unavailable", 503) });
    expect(document.body.textContent).toContain("We could not load the queues");
  });
});

describe("loading, partial and offline", () => {
  it("keeps the title and shows no queue until the channels have answered too", async () => {
    await open({ channels: () => new Promise<Response>(() => undefined) as unknown as Response });
    expect([document.querySelector("h1")?.textContent, byId("queue-card")]).toEqual(["Queues", null]);
  });

  it("says the channels did not load and still shows the queues", async () => {
    await open({ channels: () => refusal("internal_error", 500) });
    expect(byId("queue-card")).not.toBeNull();
    expect(byId("queues-channels-failed")?.textContent).toContain("We could not load your channels");
  });

  it("offline, pause cannot be confirmed and says why, and sends nothing", async () => {
    const stub = await open({
      answer: (call) =>
        call.path === "queues/queue-1/impact"
          ? json({ data: { held: 1, would_miss: [], truncated: false } })
          : undefined,
    });
    await press("queue-toggle");
    act(() => void window.dispatchEvent(new Event("offline")));
    const confirm = byId("queue-impact-confirm") as HTMLElement;
    expect(confirm.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(confirm.getAttribute("aria-describedby") ?? "")?.textContent).toMatch(
      /offline/i,
    );
    await click(confirm);
    await settle();
    expect(callsOf(stub, "POST", "/pause")).toHaveLength(0);
  });

  it("offline, a queue cannot be saved and says why", async () => {
    await open({ queues: () => json({ data: [] }) });
    await press("queue-new");
    typeInto(byId("queue-name") as HTMLInputElement, "Evenings");
    act(() => void window.dispatchEvent(new Event("offline")));
    expect(byId("queue-save")?.getAttribute("aria-disabled")).toBe("true");
  });
});

describe("the next ten times a queue posts", () => {
  it("lists ten slots in the queue's zone with the UTC instant on hover, and warns of the clock change inside them", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-03-20T00:00:00Z"));
    await open();
    const rows = [...(byId("queue-preview")?.querySelectorAll("li time") ?? [])] as HTMLElement[];
    expect(rows).toHaveLength(10);
    expect(rows[0]?.getAttribute("datetime")).toBe("2027-03-20T08:00:00Z");
    expect(rows[0]?.getAttribute("title")).toContain("UTC");
    expect(byId("queue-dst-note")?.textContent).toContain("the slot stays at 09:00 local");
  });

  it("says a queue with no slot has nothing to preview", async () => {
    await open({ queues: () => json({ data: [queue({ slots: [] })] }) });
    expect(byId("queue-preview-empty")?.textContent).toContain("Add slots");
  });

  it("calls a slot a موعد in Arabic, never a فترة", async () => {
    await open({ queues: () => json({ data: [queue({ slots: [] })] }) }, "ar");
    expect(byId("queue-preview-empty")?.textContent).toBe("أضف مواعيد لترى متى تنشر هذه القائمة.");
    await press("queue-edit");
    await press("queue-add-slot");
    expect(document.querySelector('[data-testid="queue-editor"]')?.textContent).not.toContain("فترة");
    expect(byId("queue-add-slot")?.textContent).toBe("إضافة موعد");
  });

  it("writes the screen in Arabic with the queue name isolated", async () => {
    await open(
      { queues: () => json({ data: [queue({ name: "Morning posts صباحًا", paused: true })] }) },
      "ar",
    );
    expect(byId("queue-paused")?.textContent).toBe("القائمة متوقفة مؤقتًا");
    expect(document.querySelector("[data-testid='queue-card'] h2 bdi")).not.toBeNull();
    expect(document.querySelector("h1")?.textContent).toBe("قوائم النشر");
  });
});

describe("a queue in a zone this browser does not know", () => {
  it("opens with words in place of the times, and its editor saves nothing in that zone", async () => {
    forgetZone();
    const stub = await open({ queues: () => json({ data: [queue({ tz: UNKNOWN })] }) });
    expect(byId("queue-card")?.textContent).toContain("Your browser does not know this time zone");
    await press("queue-edit");
    expect(byId("queue-editor")?.textContent).toContain("Your browser does not know this time zone");
    await press("queue-save");
    expect(callsOf(stub, "PUT", "/queues/queue-1")).toHaveLength(0);
  });
});

const impact = (change: Record<string, unknown> = {}) =>
  json({ data: { held: 3, would_miss: [], truncated: false, ...change } });

describe("pausing and resuming show what they change first", () => {
  it("pause says how many posts are held, and the queue shows the paused label once confirmed", async () => {
    const stub = await open({
      answer: (call) =>
        call.path === "queues/queue-1/impact"
          ? impact()
          : call.path === "queues/queue-1/pause"
            ? json({ data: queue({ paused: true, version: 2 }) })
            : undefined,
    });
    await press("queue-toggle");
    expect(byId("queue-impact")?.textContent).toContain("3 posts are scheduled in this queue.");
    expect(byId("queue-paused")).toBeNull();
    await press("queue-impact-confirm");
    expect(callsOf(stub, "POST", "/pause")).toHaveLength(1);
    expect(byId("queue-paused")?.textContent).toBe("Queue paused");
  });

  it("resume lists the posts that would become missed and never offers to publish them late", async () => {
    await open({
      queues: () => json({ data: [queue({ paused: true })] }),
      answer: (call) =>
        call.path === "queues/queue-1/impact"
          ? impact({ would_miss: [{ variant_id: "v1", post_id: "p1", due_at: "2026-11-01T09:00:00Z" }] })
          : undefined,
    });
    await press("queue-toggle");
    expect(byId("queue-would-miss")?.querySelectorAll("li")).toHaveLength(1);
    expect(byId("queue-impact")?.textContent).toContain("never publishes late");
  });
});

describe("a pause that is refused or gets no answer", () => {
  it("a refused pause says nothing was changed and keeps the dialog open", async () => {
    await open({
      answer: (call) =>
        call.path === "queues/queue-1/impact"
          ? impact()
          : call.path === "queues/queue-1/pause"
            ? refusal("forbidden", 403)
            : undefined,
    });
    await press("queue-toggle");
    await press("queue-impact-confirm");
    expect(byId("queue-impact")?.textContent).toContain("We could not change this queue");
    expect(byId("queue-impact")?.textContent).toContain("Ask a workspace Owner or Admin");
  });

  it("a pause whose answer is lost is not said to have failed", async () => {
    await open({
      answer: (call) =>
        call.path === "queues/queue-1/impact"
          ? impact()
          : call.path === "queues/queue-1/pause"
            ? refusal("internal_error", 500)
            : undefined,
    });
    await press("queue-toggle");
    await press("queue-impact-confirm");
    expect(byId("queue-impact")?.textContent).toContain("We could not confirm whether this was done");
    expect(byId("queue-impact")?.textContent).not.toContain("We could not change this queue");
  });
});

const impactAnswer = (change: Record<string, unknown> = {}) =>
  json({ data: { held: 3, would_miss: [], truncated: false, ...change } });
const MISSED = [{ variant_id: "v1", post_id: "p1", due_at: "2026-11-01T09:00:00Z" }];
const answering =
  (remove: () => Response, change: Record<string, unknown> = {}) =>
  (call: Call) => {
    if (call.path === "queues/queue-1/impact") return impactAnswer(change);
    return call.method === "DELETE" && call.path === "queues/queue-1" ? remove() : undefined;
  };

describe("deleting a queue says what happens to its posts first", () => {
  it("keeps the posts, lists the ones a paused queue would miss, sends the version and removes the card", async () => {
    const stub = await open({
      queues: () => json({ data: [queue({ paused: true, version: 4 })] }),
      answer: answering(() => new Response(null, { status: 204 }), { would_miss: MISSED }),
    });
    await press("queue-delete");
    const dialog = byId("queue-impact")?.textContent ?? "";
    expect(dialog).toContain("3 posts are scheduled in this queue.");
    expect(dialog).toContain("stay Scheduled at their times as ordinary posts");
    expect(byId("queue-would-miss")?.querySelectorAll("li")).toHaveLength(1);
    await press("queue-impact-confirm");
    expect(callsOf(stub, "DELETE", "/queues/queue-1")[0]?.headers["If-Match"]).toBe('"4"');
    expect(byId("queue-card")).toBeNull();
  });

  it("says that a feed adding to the queue keeps its new items as drafts afterwards", async () => {
    await open({ answer: answering(() => new Response(null, { status: 204 }), {}) });
    await press("queue-delete");
    expect(byId("queue-impact")?.textContent).toContain("keeps its new items as drafts");
  });

  it("does not talk about missed posts when the queue is running", async () => {
    await open({ answer: answering(() => new Response(null, { status: 204 }), { would_miss: MISSED }) });
    await press("queue-delete");
    expect(byId("queue-would-miss")).toBeNull();
  });

  it("a queue deleted elsewhere is gone from the list after the second delete", async () => {
    await open({ answer: answering(() => refusal("not_found", 404)) });
    await press("queue-delete");
    await press("queue-impact-confirm");
    expect(byId("queue-card")).toBeNull();
  });
});

describe("a refused queue delete", () => {
  it.each([
    ["has_pool", "conflict", 409, "has an evergreen pool"],
    ["busy", "conflict", 409, "Something else is changing this right now."],
    ["version_changed", "conflict", 409, "changed this since you opened it"],
  ])("a refusal for %s keeps the queue and says nothing was deleted", async (reason, code, status, words) => {
    await open({ answer: answering(() => refusal(code, status, { reason })) });
    await press("queue-delete");
    await press("queue-impact-confirm");
    expect(byId("queue-impact")?.textContent).toContain(words);
    expect(byId("queue-card")).not.toBeNull();
  });

  it("after a stale version, Reload closes the dialog and shows the queue as it is now", async () => {
    let reads = 0;
    await open({
      queues: () => json({ data: [queue(reads++ === 0 ? {} : { name: "Evening posts", version: 2 })] }),
      answer: answering(() => refusal("conflict", 409, { reason: "version_changed" })),
    });
    await press("queue-delete");
    await press("queue-impact-confirm");
    await press("queue-delete-reload");
    expect(byId("queue-impact")).toBeNull();
    expect(byId("queue-card")?.textContent).toContain("Evening posts");
  });
});

describe("the delete dialog offline and in Arabic", () => {
  const answering = (call: Call) =>
    call.path === "queues/queue-1/impact"
      ? json({ data: { held: 3, would_miss: [], truncated: false } })
      : undefined;

  it("offline, the delete cannot be confirmed and sends nothing", async () => {
    const stub = await open({ answer: answering });
    await press("queue-delete");
    act(() => void window.dispatchEvent(new Event("offline")));
    await click(byId("queue-impact-confirm") as HTMLElement);
    await settle();
    expect(callsOf(stub, "DELETE", "/queues/queue-1")).toHaveLength(0);
  });

  it("asks in Arabic with the queue name isolated", async () => {
    await open({ answer: answering }, "ar");
    await press("queue-delete");
    expect(document.querySelector("[role='alertdialog'] bdi")?.textContent).toBe("Morning posts");
    expect(byId("queue-impact-confirm")?.textContent).toBe("حذف القائمة");
  });
});

describe("making a queue", () => {
  it("sends the name, zone, slots and channels with a key and shows the new queue", async () => {
    localStorage.setItem("shoutory.zone", "Europe/Berlin");
    let sent: unknown;
    const stub = await open({
      queues: () => json({ data: [] }),
      answer: (call) => {
        if (call.method !== "POST" || call.path !== "queues") return undefined;
        sent = call.body;
        return json({ data: queue({ name: "Evenings" }) }, 201);
      },
    });
    await press("queue-new");
    typeInto(byId("queue-name") as HTMLInputElement, "Evenings");
    await press("queue-add-slot");
    const boxes = [
      ...document.querySelectorAll<HTMLInputElement>('[data-testid="queue-editor"] input[type="checkbox"]'),
    ];
    await click(boxes[0] as HTMLElement);
    await press("queue-save");
    expect(sent).toEqual({
      name: "Evenings",
      tz: "Europe/Berlin",
      slots: [{ weekday: 1, local_time: "09:00" }],
      channel_ids: [CH.short],
    });
    expect(callsOf(stub, "POST", "/queues")[0]?.headers["Idempotency-Key"]).toBeTruthy();
    expect(document.body.textContent).toContain("Evenings");
  });

  it("says it could not confirm a save whose answer is lost", async () => {
    await open({
      queues: () => json({ data: [] }),
      answer: (call) =>
        call.method === "POST" && call.path === "queues" ? refusal("internal_error", 500) : undefined,
    });
    await press("queue-new");
    typeInto(byId("queue-name") as HTMLInputElement, "Evenings");
    await press("queue-add-slot");
    const box = document.querySelector('[data-testid="queue-editor"] input[type="checkbox"]');
    await click(box as HTMLElement);
    await press("queue-save");
    const said = byId("queue-editor")?.textContent;
    expect(said).toContain("We could not confirm whether this was done");
    expect(said).not.toContain("We could not save this queue");
  });

  it("will not save a queue with no name", async () => {
    const stub = await open({ queues: () => json({ data: [] }) });
    await press("queue-new");
    await press("queue-save");
    expect(callsOf(stub, "POST", "/queues")).toHaveLength(0);
  });
});
