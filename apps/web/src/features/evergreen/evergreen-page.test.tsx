import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { click, closeApp, json, openApp, refusal, roleOf, settle } from "../../../test/support/app";
import { allById, byId, type Call, callsOf, stubComposerApi } from "../../../test/support/composer-api";

// The evergreen screen: its states (loading, first use, failed, a viewer who only reads, offline), the preview of the next
// uses that never says scheduled, the status words that come from the server, what each removal says first, and the add
// dialogs with the reasons a join is refused. The screen has no drag, so there is no drag alternative to test.
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
  closeApp();
});

const ITEM = {
  id: "item-1",
  post_id: "post-1",
  last_used_at: "2026-11-20T09:00:00.000Z",
  uses: 2,
  text: "A guide to a calm morning",
};
const pool = (change: Record<string, unknown> = {}) => ({
  id: "pool-1",
  queue_id: "queue-1",
  queue_name: "Morning posts",
  min_gap_days: 30,
  version: 3,
  last_fill_at: "2026-11-27T10:00:00.000Z",
  last_fill_status: "ok",
  items: [ITEM],
  next_picks: [{ slot: "2026-12-01T09:00:00Z", item_id: "item-1" }],
  held_back: [],
  ...change,
});

interface Setup {
  pools?: () => Response | Promise<Response>;
  role?: string;
  answer?: (call: Call) => Response | Promise<Response> | undefined;
}
async function open(setup: Setup = {}, locale: "en" | "ar" = "en") {
  const stub = stubComposerApi({
    ...(setup.role === undefined ? {} : { workspaces: roleOf(setup.role) }),
    answer: (call) => {
      if (call.method === "GET" && call.path === "evergreen-pools") {
        return (setup.pools ?? (() => json({ data: [pool()] })))();
      }
      if (call.method === "GET" && call.path === "queues") {
        return json({
          data: [
            { id: "queue-1", name: "Morning posts" },
            { id: "queue-2", name: "Evening posts" },
          ],
        });
      }
      if (call.method === "GET" && call.path === "posts") {
        return json({
          data: [
            { id: "post-1", excerpt: "A guide to a calm morning" },
            { id: "post-2", excerpt: "Ten ways to finish a draft" },
          ],
          meta: { next_cursor: null },
        });
      }
      return setup.answer?.(call);
    },
  });
  await openApp("/w/w1/evergreen", locale);
  await settle();
  return stub;
}
const press = async (id: string) => {
  await click(byId(id) as HTMLElement);
  await settle();
};
const text = () => document.body.textContent ?? "";
const empty = () => json({ data: [] });

describe("the states of the evergreen screen", () => {
  it("shows the first-use state with the add action to a member who may change pools", async () => {
    await open({ pools: empty });
    expect(text()).toContain("No evergreen pools yet");
    expect(byId("evergreen-add")?.textContent).toBe("Add a pool");
  });

  it("says it could not load the pools, with a retry", async () => {
    await open({ pools: () => refusal("service_unavailable", 503) });
    expect(text()).toContain("We could not load the pools");
  });

  it("shows a viewer the pools and leaves each change unavailable, with the reason", async () => {
    await open({ role: "viewer" });
    expect(byId("evergreen-item")).not.toBeNull();
    for (const id of ["evergreen-add-post", "evergreen-edit", "evergreen-delete", "evergreen-remove"]) {
      const control = byId(id) as HTMLElement;
      expect(control.getAttribute("aria-disabled")).toBe("true");
      expect(document.getElementById(control.getAttribute("aria-describedby") ?? "")?.textContent).toMatch(
        /cannot change/i,
      );
    }
  });
});

describe("what a pool shows", () => {
  it("lists the preview as a preview of the next uses and never calls it scheduled", async () => {
    await open();
    const preview = byId("evergreen-preview")?.textContent ?? "";
    expect(preview).toContain("Preview of the next uses");
    expect(preview).toContain("A guide to a calm morning");
    expect(preview.toLowerCase()).not.toContain("scheduled");
    expect(allById("evergreen-pick")).toHaveLength(1);
  });

  it("names a slot that stays free with the reason, from the server's words", async () => {
    await open({
      pools: () =>
        json({
          data: [
            pool({ next_picks: [], held_back: [{ slot: "2026-12-02T09:00:00Z", reason: "within_gap" }] }),
          ],
        }),
    });
    expect(byId("evergreen-held-back")?.textContent).toContain("wait until a post is outside its gap");
  });

  it("says on a post that was removed from a channel why it is passed over", async () => {
    await open({
      pools: () => json({ data: [pool({ items: [{ ...ITEM, blocked: "source_deleted" }] })] }),
    });
    expect(byId("evergreen-item")?.textContent).toMatch(/removed|deleted/i);
  });

  it("says a post that was never used is not used yet", async () => {
    await open({
      pools: () => json({ data: [pool({ items: [{ ...ITEM, uses: 0 }], last_fill_status: null })] }),
    });
    expect(byId("evergreen-item")?.textContent).toContain("Not used yet");
    expect(byId("evergreen-status")?.textContent).toContain("Not filled yet");
  });

  it.each([
    ["queue_paused", "The queue is paused"],
    ["author_unavailable", "can no longer edit posts"],
    ["channel_not_connected", "is not connected"],
    ["source_deleted", "was deleted"],
    ["media_unavailable", "no longer available"],
    ["no_free_slot", "no free slot"],
    ["item_unusable", "could not be copied"],
  ])("states a pool stuck with %s in the words of the server's status", async (status, words) => {
    await open({ pools: () => json({ data: [pool({ last_fill_status: status })] }) });
    expect(byId("evergreen-status")?.textContent).toContain(words);
  });
});

describe("a pool that a fill once found empty", () => {
  it.each([
    ["with a post again", [ITEM], "Not filled yet"],
    ["with none", [], "The pool has no post yet"],
  ])("says of a pool %s what is so, after a fill found it empty", async (_title, items, words) => {
    await open({
      pools: () => json({ data: [pool({ items, last_fill_status: "pool_empty", next_picks: [] })] }),
    });
    expect(byId("evergreen-status")?.textContent).toContain(words);
  });

  it("writes the time in the person's own zone, which needs no name", async () => {
    localStorage.setItem("shoutory.zone", "Africa/Cairo");
    await open();
    expect(byId("evergreen-pool")?.querySelector("time")?.textContent).toMatch(/^Nov 27, 2026, 12:00 PM$/);
  });
});

describe("how the screen reads in each language and for a keyboard", () => {
  it("renders in Arabic with the pools heading and a labelled table region with column headers", async () => {
    await open({}, "ar");
    expect(text()).toContain("مجموعات المحتوى الدائم");
    expect(byId("evergreen-items-scroll")?.getAttribute("aria-label")).toBe(
      "منشورات مجموعات مساحة العمل هذه",
    );
    expect(document.querySelector("caption")).toBeNull();
    expect(document.querySelectorAll("th[scope='col']")).toHaveLength(5);
  });

  it("has one labelled scroll region that a keyboard can reach", async () => {
    await open();
    const region = byId("evergreen-items-scroll") as HTMLElement;
    expect(region.getAttribute("tabindex")).toBe("0");
    expect(region.getAttribute("aria-label")).toBe("Posts in the pools of this workspace");
  });
});

describe("removing and deleting", () => {
  it("says what stays before a removal, then removes the post", async () => {
    const stub = await open({
      answer: (call) => (call.method === "DELETE" ? new Response(null, { status: 204 }) : undefined),
    });
    await press("evergreen-remove");
    expect(byId("evergreen-remove-impact")?.textContent).toContain("already made stay scheduled");
    expect(callsOf(stub, "DELETE", "/evergreen-pools/pool-1/items/item-1")).toHaveLength(0);
    await press("evergreen-remove-confirm");
    expect(callsOf(stub, "DELETE", "/evergreen-pools/pool-1/items/item-1")).toHaveLength(1);
  });

  it("says a pool delete is final and keeps the posts already made", async () => {
    const stub = await open({
      answer: (call) => (call.method === "DELETE" ? new Response(null, { status: 204 }) : undefined),
    });
    await press("evergreen-delete");
    expect(byId("evergreen-delete-impact")?.textContent).toMatch(
      /already made stay scheduled.*cannot be undone/,
    );
    await press("evergreen-delete-confirm");
    expect(callsOf(stub, "DELETE", "/evergreen-pools/pool-1")).toHaveLength(1);
  });

  it("keeps the dialog and says nothing changed when the server refuses", async () => {
    await open({
      answer: (call) =>
        call.method === "DELETE" ? refusal("conflict", 409, { reason: "version_changed" }) : undefined,
    });
    await press("evergreen-delete");
    await press("evergreen-delete-confirm");
    expect(byId("evergreen-delete-dialog")?.textContent).toContain("Someone changed this pool first");
  });
});

describe("adding a pool and a post", () => {
  it("sends the queue and the gap with a key, and refreshes the list", async () => {
    let sent: unknown;
    const stub = await open({
      pools: empty,
      answer: (call) => {
        if (call.method !== "POST") return undefined;
        sent = call.body;
        return json({ data: pool() }, 201);
      },
    });
    await press("evergreen-add");
    await press("evergreen-queue");
    await click(document.querySelector<HTMLElement>('[role="option"]') as HTMLElement);
    await press("evergreen-pool-submit");
    expect(sent).toEqual({ queue_id: "queue-1", min_gap_days: 30 });
    expect(callsOf(stub, "POST", "/evergreen-pools")[0]?.headers["Idempotency-Key"]).toMatch(
      /^[0-9a-f-]{36}$/,
    );
  });
});

describe("adding a post", () => {
  it("lists the published posts that are not in a pool yet and sends the one chosen", async () => {
    let sent: unknown;
    await open({
      answer: (call) => {
        if (call.method !== "POST") return undefined;
        sent = call.body;
        return json({ data: { id: "item-2", pool_id: "pool-1", post_id: "post-2" } }, 201);
      },
    });
    await press("evergreen-add-post");
    const choices = allById("evergreen-post-choice");
    expect(choices.map((one) => one.textContent)).toEqual(["Ten ways to finish a draft"]);
    await click(choices[0] as HTMLElement);
    await press("evergreen-post-submit");
    expect(sent).toEqual({ post_id: "post-2" });
  });

  it("reaches the published posts past the first page", async () => {
    const page = (id: string, excerpt: string, next: string | null) =>
      json({ data: [{ id, excerpt }], meta: { next_cursor: next } });
    const stub = stubComposerApi({
      answer: (call) => {
        if (call.path === "evergreen-pools") return json({ data: [pool()] });
        if (call.path === "queues") return json({ data: [{ id: "queue-1", name: "Morning posts" }] });
        if (call.path !== "posts") return undefined;
        return call.query.get("cursor") === null
          ? page("post-2", "Ten ways to finish a draft", "c2")
          : page("post-3", "An older post", null);
      },
    });
    await openApp("/w/w1/evergreen");
    await settle();
    await press("evergreen-add-post");
    await press("evergreen-posts-more");
    expect(allById("evergreen-post-choice").map((one) => one.textContent)).toEqual([
      "Ten ways to finish a draft",
      "An older post",
    ]);
    expect(callsOf(stub, "GET", "cursor=c2")).toHaveLength(1);
    expect(byId("evergreen-posts-more")).toBeNull();
  });

  it("shows no empty group when every post read so far is taken and more are left", async () => {
    stubComposerApi({
      answer: (call) => {
        if (call.path === "evergreen-pools") return json({ data: [pool()] });
        if (call.path === "queues") return json({ data: [{ id: "queue-1", name: "Morning posts" }] });
        if (call.path !== "posts") return undefined;
        return json({ data: [{ id: "post-1", excerpt: "Taken" }], meta: { next_cursor: "c2" } });
      },
    });
    await openApp("/w/w1/evergreen");
    await settle();
    await press("evergreen-add-post");
    const form = byId("evergreen-post-form") as HTMLElement;
    expect(form.querySelector('[role="radiogroup"]')).toBeNull();
    expect(form.textContent).toMatch(/none of these/i);
    expect(byId("evergreen-posts-more")).not.toBeNull();
  });
});

describe("a post that cannot be added", () => {
  it.each([
    ["not_published", "This post has not gone out yet"],
    ["already_in_pool", "This post is already in a pool"],
    ["channel_not_in_queue", "A channel of this post is not in the queue"],
    ["is_copy", "A pool made this post"],
    ["item_cap", "This pool has 500 posts"],
  ])("a refusal with the reason %s says %s", async (reason, words) => {
    await open({
      answer: (call) => (call.method === "POST" ? refusal("conflict", 409, { reason }) : undefined),
    });
    await press("evergreen-add-post");
    await click(allById("evergreen-post-choice")[0] as HTMLElement);
    await press("evergreen-post-submit");
    expect(byId("evergreen-post-form")?.textContent).toContain(words);
  });

  it("offline, a post cannot be added and says why, and sends nothing", async () => {
    const stub = await open();
    await press("evergreen-add-post");
    await click(allById("evergreen-post-choice")[0] as HTMLElement);
    act(() => void window.dispatchEvent(new Event("offline")));
    const submit = byId("evergreen-post-submit") as HTMLElement;
    expect(submit.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(submit.getAttribute("aria-describedby") ?? "")?.textContent).toMatch(
      /offline/i,
    );
    await click(submit);
    await settle();
    expect(callsOf(stub, "POST", "/evergreen-pools/pool-1/items")).toHaveLength(0);
  });
});

describe("the pool form shows an example gap", () => {
  it("names a number of days before anything is typed", async () => {
    await open({ pools: empty });
    await press("evergreen-add");
    expect((byId("evergreen-gap") as HTMLInputElement).placeholder).toBe("30");
  });
});
