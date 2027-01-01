import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  channelPage,
  click,
  closeApp,
  json,
  openApp,
  refusal,
  roleOf,
  settle,
} from "../../../test/support/app";
import {
  allById,
  byId,
  type Call,
  CH,
  CHANNELS,
  callsOf,
  stubComposerApi,
  typeInto,
} from "../../../test/support/composer-api";

// The feeds screen: its states (loading, first use, failed, partial, channels unavailable, author unavailable, a viewer
// who only reads, offline), the add form with the reasons a save is refused, and the impact each pause or delete states
// first. The screen has no drag, so there is no drag alternative to test.
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
  closeApp();
});

const feed = (change: Record<string, unknown> = {}) => ({
  id: "feed-1",
  url: "https://news.example.test/very/long/address/of/a/feed/that/must/wrap/in/a/narrow/column.xml",
  interval_minutes: 60,
  active: true,
  pause_reason: null,
  failures: 0,
  last_status: "ok",
  last_counts: { created: 2, failed: 0, listed: 10 },
  last_fetched_at: "2026-11-27T10:00:00.000Z",
  next_fetch_at: "2026-11-27T11:00:00.000Z",
  version: 3,
  channels: [{ id: CH.short, name: "Short One" }],
  queue_id: null,
  daily_cap: 10,
  ...change,
});

const QUEUE = {
  id: "queue-1",
  name: "Morning posts",
  tz: "Europe/Berlin",
  paused: false,
  version: 1,
  slots: [{ weekday: 1, local_time: "09:00" }],
  channel_ids: [CH.short],
};

interface Setup {
  feeds?: () => Response | Promise<Response>;
  role?: string;
  channels?: () => Response;
  queues?: () => Response | Promise<Response>;
  answer?: (call: Call) => Response | Promise<Response> | undefined;
}
async function open(setup: Setup = {}, locale: "en" | "ar" = "en") {
  const stub = stubComposerApi({
    channelList: setup.channels ?? (() => channelPage(CHANNELS, null, [])),
    ...(setup.role === undefined ? {} : { workspaces: roleOf(setup.role) }),
    answer: (call) => {
      if (call.method === "GET" && call.path === "rss-feeds") {
        return (setup.feeds ?? (() => json({ data: { items: [feed()] } })))();
      }
      if (call.method === "GET" && call.path === "queues")
        return (setup.queues ?? (() => json({ data: [QUEUE] })))();
      return setup.answer?.(call);
    },
  });
  await openApp("/w/w1/rss", locale);
  await settle();
  return stub;
}
const press = async (id: string) => {
  await click(byId(id) as HTMLElement);
  await settle();
};
const text = () => document.body.textContent ?? "";
const empty = () => json({ data: { items: [] } });
const fill = async (url: string) => {
  await press("rss-add");
  typeInto(byId("rss-url") as HTMLInputElement, url);
  await settle();
  await click(allById("rss-channel")[0]?.querySelector("input") as HTMLElement);
};

describe("the states of the feeds screen", () => {
  it("shows the first-use state with the add action to a member who may change feeds", async () => {
    await open({ feeds: empty });
    expect(text()).toContain("No feeds yet");
    expect(byId("rss-add")?.textContent).toBe("Add a feed");
  });

  it("says it could not load the feeds, with a retry", async () => {
    await open({ feeds: () => refusal("service_unavailable", 503) });
    expect(text()).toContain("We could not load the feeds");
  });

  it.each([
    ["a read that worked", {}, "Read normally"],
    ["an address that is not allowed", { last_status: "address_not_allowed" }, "This address is not allowed"],
    ["an unreachable site", { last_status: "fetch_failed", failures: 2 }, "The site could not be reached"],
    ["an unchanged feed", { last_status: "not_modified" }, "Unchanged since the last read"],
    ["a feed not yet read", { last_status: null, last_fetched_at: null, last_counts: null }, "Not read yet"],
    [
      "none of its channels connected",
      { active: false, pause_reason: "channels_unavailable" },
      "none of its channels is connected",
    ],
    [
      "its author no longer able to edit",
      { active: false, pause_reason: "author_unavailable" },
      "can no longer edit posts",
    ],
    ["a pause by a member", { active: false, pause_reason: "user" }, "Paused by a member"],
  ])("states %s from the server's last read", async (_what, change, words) => {
    await open({ feeds: () => json({ data: { items: [feed(change)] } }) });
    expect(byId("rss-status")?.textContent).toContain(words);
  });
});

describe("what the feeds screen shows for a feed and for who is looking", () => {
  it("lists the count of items that could not be made into drafts and the drafts made", async () => {
    await open({
      feeds: () =>
        json({
          data: { items: [feed({ last_counts: { created: 3, failed: 2, listed: 10 } })] },
        }),
    });
    expect(byId("rss-status")?.textContent).toContain("2 items could not be made into drafts");
    expect(byId("rss-counts")?.textContent).toContain("3 drafts made of 10 items listed");
    // The column of a date is held open, so the date takes two lines at most.
    expect(byId("rss-row")?.querySelector("time")?.closest("td")?.classList).toContain("min-w-52");
  });

  it("shows a viewer the feeds and leaves each change unavailable, with the reason", async () => {
    await open({ role: "viewer" });
    expect(byId("rss-row")).not.toBeNull();
    for (const id of ["rss-pause", "rss-delete"]) {
      const control = byId(id) as HTMLElement;
      expect(control.getAttribute("aria-disabled")).toBe("true");
      expect(document.getElementById(control.getAttribute("aria-describedby") ?? "")?.textContent).toMatch(
        /cannot change/i,
      );
    }
  });

  it("names the address in its own direction and writes the time in the person's zone", async () => {
    localStorage.setItem("shoutory.zone", "Africa/Cairo");
    await open();
    expect(byId("rss-row")?.querySelector("bdi")?.getAttribute("dir")).toBe("ltr");
    expect(byId("rss-row")?.querySelector("time")?.textContent).toMatch(/^Nov 27, 2026, 12:00 PM$/);
  });

  it("renders in Arabic with the feeds heading and a table that has a caption and column headers", async () => {
    await open({}, "ar");
    expect(text()).toContain("المصادر");
    expect(document.querySelector("caption")?.textContent).toBe("مصادر مساحة العمل هذه");
    expect(document.querySelectorAll("th[scope='col']")).toHaveLength(5);
  });
});

describe("pausing, resuming and deleting a feed", () => {
  it("says what a pause leaves, then sends the version the member saw and shows the result", async () => {
    let sent: unknown;
    const stub = await open({
      answer: (call) => {
        if (call.method !== "PATCH") return undefined;
        sent = call.body;
        return json({ data: feed({ active: false, pause_reason: "user", version: 4 }) });
      },
    });
    await press("rss-pause");
    expect(byId("rss-pause-impact")?.textContent).toContain("Drafts already made stay");
    expect(callsOf(stub, "PATCH", "/rss-feeds/feed-1")).toHaveLength(0);
    await press("rss-pause-confirm");
    expect(sent).toEqual({ expected_version: 3, active: false });
    expect(byId("rss-status")?.textContent).toContain("Paused by a member");
    expect(byId("rss-resume")).not.toBeNull();
  });

  it("resumes a paused feed in one press", async () => {
    let sent: unknown;
    await open({
      feeds: () => json({ data: { items: [feed({ active: false, pause_reason: "user" })] } }),
      answer: (call) => {
        if (call.method !== "PATCH") return undefined;
        sent = call.body;
        return json({ data: feed({ version: 4 }) });
      },
    });
    await press("rss-resume");
    expect(sent).toEqual({ expected_version: 3, active: true });
    expect(byId("rss-pause")).not.toBeNull();
  });

  it("says a delete is final and keeps the drafts, then removes the row", async () => {
    const stub = await open({
      answer: (call) => (call.method === "DELETE" ? new Response(null, { status: 204 }) : undefined),
    });
    await press("rss-delete");
    expect(byId("rss-delete-impact")?.textContent).toMatch(/Drafts already made stay.*cannot be undone/);
    expect(callsOf(stub, "DELETE", "/rss-feeds/feed-1")).toHaveLength(0);
    await press("rss-delete-confirm");
    expect(callsOf(stub, "DELETE", "/rss-feeds/feed-1")).toHaveLength(1);
    expect(byId("rss-row")).toBeNull();
    expect(text()).toContain("No feeds yet");
  });

  it("keeps the dialog and says nothing changed when the server refuses", async () => {
    await open({
      answer: (call) => (call.method === "PATCH" ? refusal("conflict", 409, { reason: "stale" }) : undefined),
    });
    await press("rss-pause");
    await press("rss-pause-confirm");
    expect(byId("rss-pause-dialog")?.textContent).toContain("We could not change this feed");
  });
});

describe("adding a feed", () => {
  it("sends the address, the interval and the chosen channels with a key, and shows the new row", async () => {
    let sent: unknown;
    const stub = await open({
      feeds: empty,
      answer: (call) => {
        if (call.method !== "POST" || call.path !== "rss-feeds") return undefined;
        sent = call.body;
        return json({ data: feed({ id: "feed-2", url: "https://new.example.test/feed" }) }, 201);
      },
    });
    await fill("https://new.example.test/feed");
    await press("rss-add-submit");
    expect(sent).toEqual({
      url: "https://new.example.test/feed",
      interval_minutes: 60,
      channel_ids: [CH.short],
    });
    expect(callsOf(stub, "POST", "/rss-feeds")[0]?.headers["Idempotency-Key"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(byId("rss-row")?.textContent).toContain("new.example.test");
  });

  it("asks for the channels' signatures only when the box is ticked", async () => {
    let sent: unknown;
    await open({
      feeds: empty,
      answer: (call) => {
        if (call.method !== "POST" || call.path !== "rss-feeds") return undefined;
        sent = call.body;
        return json({ data: feed({ id: "feed-2" }) }, 201);
      },
    });
    await fill("https://new.example.test/feed");
    await click(byId("rss-signature")?.querySelector("input") as HTMLElement);
    await press("rss-add-submit");
    expect(sent).toMatchObject({ add_signature: true });
  });
});

describe("what a refused save says", () => {
  it.each([
    ["address_not_allowed", "This address is not allowed"],
    ["http_not_allowed", "This address does not use https"],
    ["not_a_feed", "This address is not a feed"],
    ["encoded_reply", "in a form we do not read"],
    ["too_large", "The feed is too large"],
    ["error_status", "The site answered with an error"],
    ["fetch_failed", "We could not read this feed"],
  ])("a refusal with the reason %s says %s and keeps what was typed", async (reason, words) => {
    await open({
      feeds: empty,
      answer: (call) =>
        call.method === "POST" ? refusal("unprocessable_content", 422, { reason }) : undefined,
    });
    await fill("https://refused.example.test/feed");
    await press("rss-add-submit");
    expect(byId("rss-add-form")?.textContent).toContain(words);
    expect((byId("rss-url") as HTMLInputElement).value).toBe("https://refused.example.test/feed");
    expect(byId("rss-add-form")?.textContent).not.toContain("refused.example.test");
  });
});

describe("the add form while it waits and when it cannot send", () => {
  it("shows the busy state while the feed is read, and sends nothing without a channel", async () => {
    let release: (answer: Response) => void = () => undefined;
    const stub = await open({
      feeds: empty,
      answer: (call) =>
        call.method === "POST"
          ? new Promise<Response>((resolve) => {
              release = resolve;
            })
          : undefined,
    });
    await press("rss-add");
    typeInto(byId("rss-url") as HTMLInputElement, "https://slow.example.test/feed");
    await press("rss-add-submit");
    expect(callsOf(stub, "POST", "/rss-feeds")).toHaveLength(0);
    await click(allById("rss-channel")[0]?.querySelector("input") as HTMLElement);
    await press("rss-add-submit");
    expect(byId("rss-add-submit")?.getAttribute("aria-busy")).toBe("true");
    expect(byId("rss-add-submit")?.textContent).toBe("Reading the feed");
    await act(async () => release(json({ data: feed() }, 201)));
  });
});

describe("closing the add form and having no channel", () => {
  it("holds Cancel while the feed is being read", async () => {
    await open({
      feeds: empty,
      answer: (call) => (call.method === "POST" ? new Promise<Response>(() => undefined) : undefined),
    });
    await fill("https://slow.example.test/feed");
    await press("rss-add-submit");
    expect(byId("rss-add-cancel")?.getAttribute("aria-disabled")).toBe("true");
    await click(byId("rss-add-cancel") as HTMLElement);
    await settle();
    expect(byId("rss-add-form")).not.toBeNull();
  });

  it("ends the save's request when the page is left while the feed is being read", async () => {
    const stub = await open({
      feeds: empty,
      answer: (call) => (call.method === "POST" ? new Promise<Response>(() => undefined) : undefined),
    });
    await fill("https://left.example.test/feed");
    await press("rss-add-submit");
    const post = stub.mock.calls.find(([, init]) => init?.method === "POST");
    const signal = post?.[1]?.signal as AbortSignal;
    expect(signal.aborted).toBe(false);
    closeApp();
    expect(signal.aborted).toBe(true);
  });

  it("offline, a feed cannot be added and says why, and sends nothing", async () => {
    const stub = await open({ feeds: empty });
    await press("rss-add");
    act(() => void window.dispatchEvent(new Event("offline")));
    const submit = byId("rss-add-submit") as HTMLElement;
    expect(submit.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(submit.getAttribute("aria-describedby") ?? "")?.textContent).toMatch(
      /offline/i,
    );
    await click(submit);
    await settle();
    expect(callsOf(stub, "POST", "/rss-feeds")).toHaveLength(0);
  });

  it("with no channel in the workspace says so and links to the channels page", async () => {
    await open({ feeds: empty, channels: () => channelPage([], null, []) });
    await press("rss-add");
    expect(byId("rss-no-channels")?.textContent).toContain("this workspace has none");
    expect(byId("rss-no-channels")?.querySelector("a")?.getAttribute("href")).toBe("/w/w1/channels");
  });
});

describe("the add form shows an example in each field", () => {
  it("names a feed address and an interval before anything is typed", async () => {
    await open();
    await press("rss-add");
    expect(["rss-url", "rss-interval"].map((id) => (byId(id) as HTMLInputElement).placeholder)).toEqual([
      "https://example.com/feed.xml",
      "60",
    ]);
  });
});

const listed =
  (items: unknown[], policy = false) =>
  () =>
    json({ data: { items, approval_policy: policy } });
const choose = async (queue: string) => {
  await press("rss-queue-choice");
  await press(`rss-queue-choice-${queue}`);
};
const cap = () => byId("rss-queue-cap") as HTMLInputElement;
const APPROVAL = "approve them, other than the person who added the feed";

describe("choosing a queue for a new feed", () => {
  it("keeps drafts unless a queue is chosen, and asks for the cap only then", async () => {
    let sent: unknown;
    await open({
      feeds: listed([]),
      answer: (call) => {
        if (call.method !== "POST") return undefined;
        sent = call.body;
        return json({ data: feed({ queue_id: "queue-1", daily_cap: 4 }) }, 201);
      },
    });
    await fill("https://queued.example.test/feed");
    expect(byId("rss-queue-choice")?.textContent).toContain("Keep new items as drafts");
    expect(cap()).toBeNull();
    await choose("queue-1");
    expect(cap().value).toBe("10");
    typeInto(cap(), "4");
    await settle();
    await press("rss-add-submit");
    expect(sent).toMatchObject({ queue_id: "queue-1", daily_cap: 4 });
  });

  it.each([
    ["with a policy", true],
    ["without a policy", false],
  ])("says who approves the items only %s", async (_what, policy) => {
    await open({ feeds: listed([], policy) });
    await press("rss-add");
    await choose("queue-1");
    const words = byId("rss-add-form")?.textContent;
    expect([words?.includes(APPROVAL), words?.includes("new items stay drafts")]).toEqual([policy, policy]);
  });

  it("titles the change dialog for the feed's settings and says while the queues are loading", async () => {
    await open({ queues: () => new Promise<Response>(() => undefined) });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await press("rss-queue-change");
    await act(() => vi.advanceTimersByTimeAsync(400));
    expect(document.querySelector('[role="dialog"] h2')?.textContent).toBe("Feed settings");
    expect(byId("rss-queue-form")?.textContent).toContain("Loading your queues");
  });

  it("says in words that the queue does not post to a chosen channel", async () => {
    await open({
      feeds: listed([]),
      answer: (call) =>
        call.method === "POST"
          ? refusal("unprocessable_content", 422, { reason: "channel_not_in_queue" })
          : undefined,
    });
    await fill("https://queued.example.test/feed");
    await choose("queue-1");
    await press("rss-add-submit");
    expect(byId("rss-add-form")?.textContent).toContain("This queue does not post to every chosen channel");
  });
});

describe("the button of a feed's settings", () => {
  it.each([
    ["en", "Settings", `Settings for \u2068${feed().url}\u2069`],
    ["ar", "الإعدادات", `الإعدادات: \u2068${feed().url}\u2069`],
  ] as const)(
    "names the button in %s by one word, and by its feed to a screen reader",
    async (locale, ...said) => {
      await open({}, locale);
      const button = byId("rss-queue-change");
      expect([button?.textContent, button?.getAttribute("aria-label")]).toEqual(said);
    },
  );
});

describe("changing where a feed's new items go", () => {
  it.each([
    ["drafts", {}, "Kept as drafts"],
    ["a queue", { queue_id: "queue-1", daily_cap: 3 }, "Morning posts, up to 3 a day"],
  ])("says on the feed that they go to %s", async (_what, change, words) => {
    await open({ feeds: listed([feed(change)]) });
    expect(byId("rss-destination")?.textContent).toContain(words);
  });

  it.each([
    ["a queue", {}, "queue-1", { queue_id: "queue-1", daily_cap: 10 }],
    ["drafts", { queue_id: "queue-1" }, "drafts", { queue_id: null }],
  ])("sends the version the member saw when the feed is set to %s", async (_what, from, to, body) => {
    let sent: unknown;
    await open({
      feeds: listed([feed(from)]),
      answer: (call) => {
        if (call.method !== "PATCH") return undefined;
        sent = call.body;
        return json({ data: feed({ ...body, version: 4 }) });
      },
    });
    await press("rss-queue-change");
    await choose(to);
    await press("rss-queue-save");
    expect(sent).toEqual({ expected_version: 3, ...body });
    expect(byId("rss-queue-form")).toBeNull();
  });

  it.each([
    [false, true],
    [true, false],
  ])("sends the choice to add signatures when it was %s", async (held, sent) => {
    let body: unknown;
    await open({
      feeds: listed([feed({ add_signature: held })]),
      answer: (call) => {
        if (call.method !== "PATCH") return undefined;
        body = call.body;
        return json({ data: feed({ add_signature: sent, version: 4 }) });
      },
    });
    await press("rss-queue-change");
    await press("rss-signature");
    await press("rss-queue-save");
    expect(body).toEqual({ expected_version: 3, queue_id: null, add_signature: sent });
  });

  it.each(["0", "51", "2.5"])("sends nothing with a cap of %s", async (value) => {
    const stub = await open({ feeds: listed([feed({ queue_id: "queue-1" })]) });
    await press("rss-queue-change");
    typeInto(cap(), value);
    await settle();
    await press("rss-queue-save");
    expect(byId("rss-queue-form")?.textContent).toContain("Use a whole number from 1 to 50.");
    expect(callsOf(stub, "PATCH", "/rss-feeds/feed-1")).toHaveLength(0);
  });
});

describe("a queue change that is refused or not allowed", () => {
  it("keeps the form and says why the queue was refused", async () => {
    await open({
      answer: (call) =>
        call.method === "PATCH"
          ? refusal("unprocessable_content", 422, { reason: "channel_not_in_queue" })
          : undefined,
    });
    await press("rss-queue-change");
    await choose("queue-1");
    await press("rss-queue-save");
    expect(byId("rss-queue-form")?.textContent).toContain("This queue does not post to every chosen channel");
  });

  it("is unavailable to a viewer", async () => {
    await open({ role: "viewer" });
    expect(byId("rss-queue-change")?.getAttribute("aria-disabled")).toBe("true");
  });

  it("says that a delete leaves what is already in the queue scheduled", async () => {
    await open({ feeds: listed([feed({ queue_id: "queue-1" })]) });
    await press("rss-delete");
    expect(byId("rss-delete-impact")?.textContent).toContain("Posts already in the queue stay scheduled");
  });
});

const queuedRead = (drafts: Record<string, number>) =>
  listed([
    feed({ queue_id: "queue-1", last_counts: { created: 5, failed: 0, listed: 8, queued: 2, drafts } }),
  ]);

describe("what the last read of a feed with a queue says", () => {
  it.each([
    ["daily_cap", "the daily limit of this feed was reached"],
    ["too_long", "the text is too long for a channel"],
    ["variable_unresolved", "a variable in the text has no value"],
    ["unsupported", "a channel needs a photo or video"],
    ["channel_not_connected", "a channel is not connected"],
    ["queue_paused", "the queue is paused"],
    ["channel_not_in_queue", "the queue no longer posts to a channel of this feed"],
    ["no_free_slot", "the queue has no free time"],
    ["no_eligible_approver", "nobody can approve them"],
    ["empty", "there was no text to post"],
    ["not_scheduled", "could not be scheduled"],
    ["something_new", "could not be scheduled"],
  ])("counts the reason %s in words", async (reason, words) => {
    await open({ feeds: queuedRead({ [reason]: 3 }) });
    expect(byId("rss-counts")?.textContent).toContain("2 went into the queue, 3 stayed drafts");
    expect(byId("rss-reasons")?.textContent).toContain(words);
  });

  it("says it in Arabic", async () => {
    await open({ feeds: queuedRead({ daily_cap: 3 }) }, "ar");
    expect(byId("rss-reasons")?.textContent).toContain("الحد اليومي");
    expect(byId("rss-destination")?.textContent).toContain("Morning posts");
  });
});
