import { afterEach, describe, expect, it, vi } from "vitest";
import {
  channelPage,
  click,
  closeApp,
  json,
  openApp,
  press,
  refusal,
  reveal,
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
} from "../../../test/support/composer-api";

// The posts of a queue and moving them: by keyboard through the menu, shown at once, and taken back when refused.
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  closeApp();
});

const QUEUE = {
  id: "queue-1",
  name: "Morning posts",
  tz: "UTC",
  paused: false,
  version: 3,
  slots: [{ weekday: 1, local_time: "09:00" }],
  channel_ids: [CH.short],
};
const row = (id: string, day: string, fixed: "held" | "left" | null = null) => ({
  post_id: id,
  slot_at: `2099-09-${day}T09:00:00.000Z`,
  excerpt: `text of ${id}`,
  fixed,
});
const THREE = [row("p1", "07"), row("p2", "14"), row("p3", "21")];
const moved = (moves: { post_id: string; slot_at: string }[]) =>
  json({ data: { version: 4, moved: moves.map((one) => ({ ...one, outcome: "scheduled" })) } });
const asked = (call: Call) => call.body as { moves: { post_id: string; slot_at: string }[] };

interface Setup {
  posts?: () => Response;
  free?: () => Response;
  arrange?: (call: Call) => Response;
  role?: string;
}
async function open(setup: Setup = {}, locale: "en" | "ar" = "en") {
  const stub = stubComposerApi({
    channelList: () => channelPage(CHANNELS, null, []),
    ...(setup.role === undefined ? {} : { workspaces: roleOf(setup.role) }),
    answer: (call) => {
      if (call.method === "GET" && call.path === "queues") return json({ data: [QUEUE] });
      if (call.path === "queues/queue-1/posts")
        return (setup.posts ?? (() => json({ data: { version: 3, posts: THREE } })))();
      if (call.path === "queues/queue-1/free-slots")
        return (
          setup.free ?? (() => json({ data: { slots: ["2099-09-28T09:00:00Z"], horizon_days: 60 } }))
        )();
      if (call.path === "queues/queue-1/arrange")
        return (setup.arrange ?? ((one) => moved(asked(one).moves)))(call);
      return undefined;
    },
  });
  await openApp("/w/w1/queues", locale);
  await settle();
  const toggle = await reveal("queue-arrange");
  if (toggle) {
    await click(toggle);
    await settle();
  }
  return stub;
}
const order = () => allById("queue-post").map((one) => one.getAttribute("data-post-id"));
async function choose(post: string, item: string) {
  const owner = document.querySelector(`[data-testid="queue-post"][data-post-id="${post}"]`);
  press(owner?.querySelector('[data-testid="queue-post-move"]') as HTMLElement, "Enter");
  await settle();
  press(byId(`queue-move-${item}`) as HTMLElement, "Enter");
  await settle();
}
const sent = (stub: Awaited<ReturnType<typeof open>>) =>
  callsOf(stub, "POST", "/arrange").map((call) => call.body);
const move = (post_id: string, day: string) => ({ post_id, slot_at: `2099-09-${day}T09:00:00.000Z` });

describe("the posts of a queue", () => {
  it("are listed in slot order, and one that cannot move says why and offers no move", async () => {
    await open({
      posts: () =>
        json({ data: { version: 3, posts: [row("p1", "07", "left"), row("p2", "14", "held"), THREE[2]] } }),
    });
    expect(order()).toEqual(["p1", "p2", "p3"]);
    expect(allById("queue-post-move")).toHaveLength(1);
    expect(allById("queue-post")[0]?.textContent).toContain("has left the queue");
    expect(allById("queue-post")[1]?.textContent).toContain("A client holds this post");
  });

  it("drag by a grip hidden from assistive technology, its button shown only on focus", async () => {
    await open();
    const post = allById("queue-post")[0];
    const button = post?.querySelector('[data-testid="queue-post-drag"]');
    expect(button?.className).toContain("sr-only focus-visible:not-sr-only");
    expect(button?.previousElementSibling?.getAttribute("aria-hidden")).toBe("true");
  });

  it("are not offered to a viewer to arrange", async () => {
    await open({ role: "viewer" });
    expect(byId("queue-arrange")).toBeNull();
  });
});

describe("moving a post of a queue by keyboard", () => {
  it.each([
    ["up", "p2", ["p2", "p1", "p3"], [move("p2", "07"), move("p1", "14")]],
    ["down", "p2", ["p1", "p3", "p2"], [move("p3", "14"), move("p2", "21")]],
    ["top", "p3", ["p3", "p1", "p2"], [move("p3", "07"), move("p1", "14"), move("p2", "21")]],
  ])("moves it %s, naming the version seen", async (item, post, after, moves) => {
    const stub = await open();
    await choose(post, item);
    expect(order()).toEqual(after);
    expect(sent(stub)).toEqual([{ version: 3, moves }]);
    expect(byId("queue-moved")?.textContent).toContain("Moved");
  });

  it.each([
    ["p1", ["top", "up"], "It is already first."],
    ["p3", ["down"], "It is already last."],
  ])("offers %s no move that would do nothing: %s", async (post, items, why) => {
    const stub = await open();
    const owner = document.querySelector(`[data-testid="queue-post"][data-post-id="${post}"]`);
    press(owner?.querySelector('[data-testid="queue-post-move"]') as HTMLElement, "Enter");
    await settle();
    for (const item of items) {
      expect(byId(`queue-move-${item}`)?.getAttribute("aria-disabled")).toBe("true");
      expect(byId(`queue-move-${item}`)?.textContent).toContain(why);
    }
    expect(sent(stub)).toEqual([]);
  });
});

describe("a move of a queued post under way or to a chosen slot", () => {
  it("shows that a move is under way and takes no second one meanwhile", async () => {
    const stub = await open({ arrange: () => new Promise<Response>(() => undefined) as unknown as Response });
    await choose("p2", "up");
    expect(byId("queue-moved")?.textContent).toContain("Moving");
    const button = allById("queue-post-move")[0] as HTMLElement;
    expect(button.getAttribute("aria-busy")).toBe("true");
    press(button, "Enter");
    await settle();
    expect(byId("queue-move-down")).toBeNull();
    expect(sent(stub)).toHaveLength(1);
  });

  it("names the zone of the slots it offers", async () => {
    await open();
    await choose("p1", "slot");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Slot (UTC)");
  });

  it("moves to a chosen free slot", async () => {
    const stub = await open();
    await choose("p1", "slot");
    press(byId("queue-slot-choice") as HTMLElement, "Enter");
    await settle();
    press(byId("queue-slot-choice-2099-09-28T09:00:00Z") as HTMLElement, "Enter");
    await settle();
    await click(byId("queue-slot-confirm") as HTMLElement);
    await settle();
    expect(sent(stub)).toEqual([{ version: 3, moves: [{ post_id: "p1", slot_at: "2099-09-28T09:00:00Z" }] }]);
    expect(order()).toEqual(["p2", "p3", "p1"]);
  });
});

const openSlots = async (free: () => Response) => {
  await open({ free });
  await choose("p1", "slot");
};
const offered = async () => {
  press(byId("queue-slot-choice") as HTMLElement, "Enter");
  await settle();
  return [...document.querySelectorAll('[role="option"]')].length;
};

describe("a long queue, and the slots offered to a post", () => {
  it("says that only the next 100 posts are shown", async () => {
    await open({ posts: () => json({ data: { version: 3, posts: THREE, more: true } }) });
    // The count is that of the rows in the answer, which the server cuts at 100.
    expect(byId("queue-more")?.textContent).toContain("Only the next 3 posts are shown");
  });

  it("says it is looking for free slots, and why Move cannot be used yet", async () => {
    await openSlots(() => new Promise<Response>(() => undefined) as unknown as Response);
    expect(byId("queue-slot-free")?.textContent).toContain("Looking for free slots");
    expect(byId("queue-slot-confirm")?.parentElement?.textContent).toContain("Choose a slot first");
    expect(await offered()).toBe(2);
  });

  it("says the free slots could not be read, reads them again, and keeps the swaps", async () => {
    let reads = 0;
    await openSlots(() => {
      reads += 1;
      return reads === 1
        ? refusal("internal_error", 500)
        : json({ data: { slots: ["2099-09-28T09:00:00Z"], horizon_days: 60 } });
    });
    expect(byId("queue-slot-free")?.textContent).toContain("We could not read the free slots");
    await click(byId("queue-slot-retry") as HTMLElement);
    await settle();
    expect(byId("queue-slot-free")?.textContent).toBe("");
    expect(await offered()).toBe(3);
  });

  it("says that no slot is free rather than that the read failed", async () => {
    await openSlots(() => refusal("unprocessable_content", 422, { reason: "no_free_slot" }));
    expect(byId("queue-slot-free")?.textContent).toContain("No slot is free");
    expect(byId("queue-slot-retry")).toBeNull();
  });
});

describe("a move that does not go through", () => {
  it("goes back and says why when the move is refused", async () => {
    await open({ arrange: () => refusal("conflict", 409, { reason: "slot_taken", post_id: "p2" }) });
    await choose("p2", "up");
    expect(order()).toEqual(["p1", "p2", "p3"]);
    expect(document.body.textContent).toContain("Another post took that slot");
  });

  it("says a restore holds one of the posts", async () => {
    await open({ arrange: () => refusal("conflict", 409, { reason: "held_by_restore", post_id: "p2" }) });
    await choose("p2", "up");
    expect(document.body.textContent).toContain("Nothing was moved. This post is held after a restore.");
  });

  it("reads the list again and says so when the queue changed", async () => {
    let reads = 0;
    await open({
      posts: () => {
        reads += 1;
        return json({ data: { version: 3, posts: reads === 1 ? THREE : [THREE[1], THREE[2]] } });
      },
      arrange: () => refusal("conflict", 409, { reason: "version_changed" }),
    });
    await choose("p2", "up");
    expect(order()).toEqual(["p2", "p3"]);
    expect(byId("queue-moved")?.textContent).toContain("This queue changed");
  });

  it("asks before posts go back to approval, with their count, and then sends the confirmation", async () => {
    const stub = await open({
      arrange: (call) =>
        (call.body as { confirm_approval_reset?: boolean }).confirm_approval_reset
          ? moved(asked(call).moves)
          : refusal("conflict", 409, { reason: "approval_reset_needs_confirm", count: "2" }),
    });
    await choose("p2", "up");
    expect(byId("queue-confirm-text")?.textContent).toContain("2 posts will wait for approval");
    await click(byId("queue-confirm") as HTMLElement);
    await settle();
    expect(order()).toEqual(["p2", "p1", "p3"]);
    expect(sent(stub)[1]).toMatchObject({ version: 3, confirm_approval_reset: true });
  });

  it("says after a move how many of the moved posts wait for approval", async () => {
    await open({
      arrange: (call) =>
        json({
          data: {
            version: 4,
            moved: asked(call).moves.map((one) => ({ ...one, outcome: "needs_approval" })),
          },
        }),
    });
    await choose("p2", "up");
    expect(byId("queue-moved")?.textContent).toContain("2 posts wait for approval");
  });
});
