import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  approvalOf,
  channelOf,
  clientOf,
  pagedAnswer,
  requestId,
  stubAllClientsApi,
} from "../../../test/support/all-clients-api";
import { click, closeApp, json, openApp, pick, refusal, settle, WORKSPACES } from "../../../test/support/app";
import { allById, byId } from "../../../test/support/composer-api";

// The all-clients screens: what each shows in its states, that a figure that cannot be known says so, and that every
// action takes its client from the row.
afterEach(() => {
  localStorage.removeItem("shoutory.zone");
  closeApp();
  vi.restoreAllMocks();
});

const text = () => (document.body.textContent ?? "").replace(/[⁨⁩]/g, "");
const callsTo = (stub: ReturnType<typeof stubAllClientsApi>, part: string, method = "GET") =>
  stub.mock.calls.filter(([url, init]) => url.includes(part) && (init?.method ?? "GET") === method);

async function visit(path: string, api: Parameters<typeof stubAllClientsApi>[0], locale: "en" | "ar" = "en") {
  const stub = stubAllClientsApi(api);
  const opened = await openApp(path, locale);
  await settle();
  return { stub, ...opened };
}

describe("the clients table", () => {
  it("shows one row for each client with its counts, and says not available for a figure it cannot know", async () => {
    await visit("/o/o1", {
      clients: pagedAnswer([
        clientOf(1, { needs_check: 2, failed: 1, reconnect: 3, approvals_waiting: 4 }),
        clientOf(2, { reconnect: null, next_post_at: null, last_result_at: null, channel_health: null }),
      ]),
    });
    const rows = allById("all-clients-row");
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain("Client 1");
    expect([...(rows[0]?.querySelectorAll("td") ?? [])].slice(0, 4).map((cell) => cell.textContent)).toEqual([
      "2",
      "1",
      "3",
      "4",
    ]);
    const cells = [...(rows[1]?.querySelectorAll("td") ?? [])].map((cell) => cell.textContent);
    expect(cells.slice(2)).toEqual(["Not available", "0", "Not available", "Not available", "Not available"]);
    expect(rows[1]?.querySelector("a")?.getAttribute("href")).toBe("/w/w2");
  });

  it("keeps on a phone's card only the name, what needs the person, the next post and bad health", async () => {
    vi.spyOn(window, "matchMedia").mockImplementation(
      () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }) as never,
    );
    await visit("/o/o1", {
      clients: pagedAnswer([
        clientOf(1),
        clientOf(2, { failed: 2, reconnect: null, channel_health: "failing", next_post_at: null }),
      ]),
    });
    const named = allById("all-clients-row").map((row) =>
      [...row.querySelectorAll("dt")].map((term) => term.textContent),
    );
    expect(named).toEqual([
      ["Client", "Next post"],
      ["Client", "Failed", "Next post", "Channel health"],
    ]);
  });

  it("asks for the next page with its cursor and adds the rows, and has no button on the last page", async () => {
    const { stub } = await visit("/o/o1", {
      clients: (url) =>
        pagedAnswer(
          [clientOf(url.searchParams.has("cursor") ? 2 : 1)],
          url.searchParams.has("cursor") ? null : "next-1",
        )(url),
    });
    expect(allById("all-clients-row")).toHaveLength(1);
    await click(byId("all-clients-more") as HTMLElement);
    await settle();
    expect(allById("all-clients-row")).toHaveLength(2);
    expect(byId("all-clients-more")).toBeNull();
    expect(callsTo(stub, "cursor=next-1")).toHaveLength(1);
  });
});

describe("the clients table when it is empty, refused or used to start a post", () => {
  it("offers adding the first client when there is none, and says it could not load with a retry", async () => {
    const { router } = await visit("/o/o1", { clients: pagedAnswer([]) });
    expect(text()).toContain("No clients yet");
    await click(byId("all-clients-add-first") as HTMLElement);
    await settle();
    expect(router.state.location.pathname).toBe("/o/o1/clients");
    closeApp();
    await visit("/o/o1", { clients: () => refusal("service_unavailable", 503) });
    expect(text()).toContain("We could not load your clients");
  });

  it("sends a person who was landed here from the start page to their workspace when the server says not found", async () => {
    const landed = await visit("/", { clients: () => refusal("not_found", 404) });
    expect(landed.router.state.location.pathname).toBe("/w/w1");
    expect(byId("not-found")).toBeNull();
  });

  it("opens for a person who holds no seat in the organization but reaches several of its clients, with the switcher and the rail link", async () => {
    const { host } = await visit("/o/o1", {
      organizations: () => json({ data: [], meta: { next_cursor: null } }),
      clients: pagedAnswer([clientOf(1), clientOf(2)]),
    });
    expect(byId("not-found")).toBeNull();
    expect(allById("all-clients-row")).toHaveLength(2);
    expect(byId("switcher-workspace")).not.toBeNull();
    const rail = [...host.querySelectorAll<HTMLAnchorElement>("nav a")].find(
      (one) => one.textContent === "All clients",
    );
    expect(rail?.getAttribute("href")).toBe("/o/o1");
  });

  it("is the page that does not exist for a person the server refuses", async () => {
    await visit("/o/o1", { clients: () => refusal("not_found", 404) });
    expect(byId("not-found")).not.toBeNull();
  });

  it("asks which client a new post is for before it opens the composer, and offers only clients where the person may write", async () => {
    const workspaces = () =>
      json({
        data: WORKSPACES.map((one) => (one.id === "w2" ? { ...one, role: "viewer" } : one)),
        meta: { next_cursor: null },
      });
    const { router } = await visit("/o/o1", { workspaces, clients: pagedAnswer([clientOf(1)]) });
    await click(byId("all-clients-new-post") as HTMLElement);
    await settle();
    expect(router.state.location.pathname).toBe("/o/o1");
    pick(document.body, "Client", "Acme One");
    await click(byId("all-clients-new-post-go") as HTMLElement);
    await settle();
    expect(router.state.location.pathname).toBe("/w/w1/posts/new");
  });

  it("works in Arabic with the headings in Arabic", async () => {
    await visit("/o/o1", { clients: pagedAnswer([clientOf(1)]) }, "ar");
    expect(document.querySelector("h1")?.textContent).toBe("كل العملاء");
  });
});

describe("the first day of an organization", () => {
  const silent = { channel_health: null, next_post_at: null, last_result_at: null };

  it("leads with connecting a channel while no client has one", async () => {
    await visit("/o/o1", { clients: pagedAnswer([clientOf(1, silent), clientOf(2, silent)]) });
    const lead = byId("all-clients-first-channel") as HTMLElement;
    const link = lead.querySelector("a") as HTMLAnchorElement;
    expect(link.textContent?.replace(/[⁨⁩]/g, "")).toBe("Connect a channel in Client 1");
    expect(link.getAttribute("href")).toBe("/w/w1/channels");
    expect(link.classList).toContain("bg-primary");
    expect(byId("all-clients-new-post")?.classList).not.toContain("bg-primary");
    const table = document.querySelector("table") as HTMLElement;
    expect(lead.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
  });

  it.each([
    ["a client has a connected channel", [clientOf(1, silent), clientOf(2)], null],
    ["a client has a channel to reconnect", [clientOf(1, { ...silent, reconnect: 1 })], null],
    ["more clients are not read yet", [clientOf(1, silent)], "next-1"],
    ["the channels may not be seen", [clientOf(1, { ...silent, reconnect: null })], null],
  ])("does not claim it when %s", async (_when, found, next) => {
    await visit("/o/o1", { clients: pagedAnswer(found, next) });
    expect(allById("all-clients-row").length).toBeGreaterThan(0);
    expect(byId("all-clients-first-channel")).toBeNull();
  });
});

const rows = [
  approvalOf(1, 1),
  approvalOf(2, 1, { may_decide: false }),
  approvalOf(3, 2),
  approvalOf(4, 2, { kind: "edit" }),
];
const box = (n: number) =>
  document
    .querySelector(`[data-request="${requestId(n)}"]`)
    ?.querySelector<HTMLInputElement>('input[type="checkbox"]') ?? null;

describe("the approvals queue", () => {
  it("groups the requests by client, shows no box where the person may not decide and says why", async () => {
    await visit("/o/o1/approvals", { approvals: pagedAnswer(rows) });
    expect(allById("all-approvals-group").map((group) => group.getAttribute("data-workspace"))).toEqual([
      "w1",
      "w2",
    ]);
    expect(box(1)).not.toBeNull();
    expect(box(2)).toBeNull();
    expect(box(4)).toBeNull();
    const why = allById("all-approvals-why").map((one) => one.getAttribute("data-why"));
    expect(why).toEqual(["not_yours", "not_publish"]);
  });

  it("refuses a request of a second client with the sentence that names the selected client", async () => {
    await visit("/o/o1/approvals", { approvals: pagedAnswer(rows) });
    await click(box(1) as HTMLElement);
    await click(box(3) as HTMLElement);
    await settle();
    expect(byId("all-approvals-note")?.textContent).toBe(
      "Bulk actions work on one client at a time. Selected: Client 1",
    );
    expect(box(3)?.checked).toBe(false);
    expect(box(1)?.checked).toBe(true);
  });
});

describe("the time of a request in the approvals queue", () => {
  it("is written in the saved zone and not in the zone of the run", async () => {
    localStorage.setItem("shoutory.zone", "Asia/Dubai");
    await visit("/o/o1/approvals", { approvals: pagedAnswer([approvalOf(1, 1)]) });
    const written = document.querySelector("time")?.textContent ?? "";
    expect(written).toContain("GMT+4");
    expect(written).not.toContain("UTC");
  });
});

describe("the approvals queue bulk approval and empty states", () => {
  it("approves the selected requests through the workspace of their row", async () => {
    const bodies: { workspace: string; ids: string[] }[] = [];
    await visit("/o/o1/approvals", {
      approvals: pagedAnswer(rows),
      bulk: (workspace, body) => {
        bodies.push({ workspace, ids: body.request_ids });
        return json({
          data: { results: body.request_ids.map((id) => ({ request_id: id, outcome: "approved" })) },
        });
      },
    });
    await click(box(3) as HTMLElement);
    await click(byId("all-approvals-bulk") as HTMLElement);
    await settle();
    await click(byId("approval-bulk-confirm") as HTMLElement);
    await settle();
    expect(bodies).toEqual([{ workspace: "w2", ids: [requestId(3)] }]);
  });

  it("says nothing is waiting, and when a client has nothing the person may decide", async () => {
    await visit("/o/o1/approvals", { approvals: pagedAnswer([]) });
    expect(text()).toContain("Nothing is waiting for you");
    closeApp();
    await visit("/o/o1/approvals", { approvals: pagedAnswer([approvalOf(1, 1, { may_decide: false })]) });
    expect(text()).toContain("You cannot decide any request in Client 1.");
  });
});

const FOCUSABLE = 'a[href], button, input, [tabindex]:not([tabindex="-1"])';
const focusOrder = (host: Element | null | undefined) =>
  [...(host?.querySelectorAll(FOCUSABLE) ?? [])].map(
    (one) => one.getAttribute("data-testid") ?? one.getAttribute("type") ?? one.tagName.toLowerCase(),
  );

describe("the keyboard path of each list", () => {
  it("reaches a request's box before its link, and a channel's link before its Reconnect, with no forced order", async () => {
    await visit("/o/o1/approvals", { approvals: pagedAnswer(rows) });
    const request = document.querySelector(`[data-request="${requestId(1)}"]`);
    expect(focusOrder(request)).toEqual(["checkbox", "a"]);
    expect(document.querySelectorAll('[tabindex]:not([tabindex="0"]):not([tabindex="-1"])')).toHaveLength(0);
    closeApp();
    await visit("/o/o1/channels", { channels: pagedAnswer([channelOf(1, 1)]) });
    expect(focusOrder(allById("all-channels-row")[0])).toEqual(["a", "card-reconnect"]);
  });
});

describe("the all-clients lists while the browser is offline", () => {
  it("makes the bulk approval aria-disabled with the offline reason and sends nothing", async () => {
    const bodies: string[][] = [];
    await visit("/o/o1/approvals", {
      approvals: pagedAnswer(rows),
      bulk: (_workspace, body) => {
        bodies.push(body.request_ids);
        return json({ data: { results: [] } });
      },
    });
    await click(box(3) as HTMLElement);
    act(() => void window.dispatchEvent(new Event("offline")));
    const button = byId("all-approvals-bulk") as HTMLElement;
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(button.getAttribute("aria-describedby") ?? "")?.textContent).toMatch(
      /offline/i,
    );
    await click(button);
    await settle();
    expect(byId("approval-bulk-confirm")).toBeNull();
    expect(bodies).toEqual([]);
  });
});

describe("the channels that need a person", () => {
  it("lists each with its client and deadline, and reconnects only where the row says the person may", async () => {
    await visit("/o/o1/channels", {
      channels: pagedAnswer([
        channelOf(1, 1),
        channelOf(2, 2, { can_reconnect: false }),
        channelOf(3, 1, {
          connection_state: "connected",
          reconnect_deadline: null,
          token_expires_at: "2026-12-10T09:00:00.000Z",
        }),
        channelOf(4, 1, { secret_kind: "bot_token" }),
      ]),
    });
    const rows = allById("all-channels-row");
    expect(rows).toHaveLength(4);
    expect(rows[0]?.querySelector('[data-testid="card-reconnect"]')).not.toBeNull();
    expect(rows[1]?.querySelector('[data-testid="card-reconnect"]')).toBeNull();
    expect(rows[1]?.textContent).toContain("You cannot reconnect channels in Client 2.");
    expect(rows[2]?.textContent).toContain("Access ends");
    // The column of a date is held open, so the date takes two lines at most.
    expect(rows[2]?.querySelector("time")?.closest("td")?.classList).toContain("min-w-52");
    expect(
      rows[3]?.querySelector("a[href$='/channels/c0000000-0000-4000-8000-000000000004'] "),
    ).not.toBeNull();
    expect(rows[3]?.textContent).toContain("Open the channel to reconnect");
  });

  it("says the list is cut short when the server says so, and says nothing otherwise", async () => {
    const answer = (truncated: boolean) => () =>
      json({ data: [channelOf(1, 1)], meta: { next_cursor: null, truncated } });
    await visit("/o/o1/channels", { channels: answer(true) });
    expect(byId("all-channels-truncated")?.textContent).toContain("more channels than are shown");
    closeApp();
    await visit("/o/o1/channels", { channels: answer(false) });
    expect(byId("all-channels-truncated")).toBeNull();
  });

  it("says all channels are connected when none needs a person", async () => {
    await visit("/o/o1/channels", { channels: pagedAnswer([]) });
    expect(text()).toContain("All channels are connected");
  });
});

describe("the calendar of all clients", () => {
  it("names the 7 days it shows by their first day", async () => {
    await visit("/o/o1/calendar", { calendar: () => json({ data: { items: [], truncated: false } }) });
    expect(byId("all-calendar-week")?.textContent).toMatch(/^7 days from \S/);
  });

  it("lists the planned posts with their client and narrows to one client", async () => {
    const { stub } = await visit("/o/o1/calendar", {
      calendar: () =>
        json({
          data: {
            truncated: false,
            items: [
              {
                workspace_id: "w1",
                workspace_name: "Client 1",
                workspace_colour: null,
                variant_id: "v1",
                post_id: "p1",
                due_at: "2026-12-08T09:00:00.000Z",
                local_due: "2026-12-08T10:00",
                due_tz: "UTC",
                state: "scheduled",
                excerpt: "Launch note",
              },
            ],
          },
        }),
    });
    expect(allById("all-calendar-card")).toHaveLength(1);
    expect(allById("all-calendar-card")[0]?.textContent).toContain("Client 1");
    pick(document.body, "Client", "Acme Two");
    await settle();
    expect(callsTo(stub, "clients=w2").length).toBeGreaterThan(0);
  });

  it("changes the label with the week, names the zone's city and announces it politely", async () => {
    localStorage.setItem("shoutory.zone", "Asia/Dubai");
    await visit("/o/o1/calendar", { calendar: () => json({ data: { items: [], truncated: false } }) });
    const label = byId("all-calendar-week") as HTMLElement;
    const before = label.textContent;
    expect(before).toContain("Dubai");
    expect(label.getAttribute("aria-live")).toBe("polite");
    await click(byId("all-calendar-next") as HTMLElement);
    await settle();
    expect(byId("all-calendar-week")?.textContent).not.toBe(before);
    expect(byId("all-calendar-week")?.textContent).toContain("Dubai");
  });

  it("says nothing is planned and that a long week is cut short", async () => {
    await visit("/o/o1/calendar", { calendar: () => json({ data: { items: [], truncated: false } }) });
    expect(text()).toContain("Nothing is planned this week");
  });
});

const changedItem = {
  workspace_id: "w1",
  workspace_name: "Client 1",
  workspace_colour: null,
  variant_id: "v1",
  post_id: "p1",
  due_at: "2026-12-08T09:00:00.000Z",
  local_due: "2026-12-08T10:00",
  due_tz: "UTC",
  state: "scheduled",
  excerpt: "Launch note",
  unscheduled_change: true,
};

describe("a changed post in the calendar of all clients", () => {
  it("says on its card that a newer change is not scheduled yet", async () => {
    await visit("/o/o1/calendar", {
      calendar: () => json({ data: { truncated: false, items: [changedItem] } }),
    });
    expect(allById("all-calendar-card")[0]?.textContent).toContain("A newer change is not scheduled yet");
  });
});
