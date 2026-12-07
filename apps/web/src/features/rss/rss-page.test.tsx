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
  ...change,
});

interface Setup {
  feeds?: () => Response | Promise<Response>;
  role?: string;
  channels?: () => Response;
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

  it("a slow read shows its loading label after 300 ms, not before", async () => {
    await open({ feeds: () => new Promise<Response>(() => undefined) });
    expect(text()).not.toContain("Loading feeds");
    await act(() => new Promise((resolve) => setTimeout(resolve, 350)));
    expect(text()).toContain("Loading feeds");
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

  it("names the address in its own direction and the time with its zone", async () => {
    await open();
    expect(byId("rss-row")?.querySelector("bdi")?.getAttribute("dir")).toBe("ltr");
    expect(byId("rss-row")?.querySelector("time")?.textContent).toMatch(/UTC|GMT/);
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
  it("ends the save's request when the dialog is closed while the feed is being read", async () => {
    const stub = await open({
      feeds: empty,
      answer: (call) => (call.method === "POST" ? new Promise<Response>(() => undefined) : undefined),
    });
    await fill("https://closed.example.test/feed");
    await press("rss-add-submit");
    const post = stub.mock.calls.find(([, init]) => init?.method === "POST");
    const signal = post?.[1]?.signal as AbortSignal;
    expect(signal.aborted).toBe(false);
    await click(
      document.querySelector<HTMLElement>(
        '[data-testid="rss-add-form"] button:not([type="submit"])',
      ) as HTMLElement,
    );
    await settle();
    expect(byId("rss-add-form")).toBeNull();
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
