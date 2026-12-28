import { afterEach, describe, expect, it, vi } from "vitest";
import { channelPage, click, closeApp, json, openApp, refusal, settle } from "../../../test/support/app";
import {
  byId,
  type Call,
  CH,
  CHANNELS,
  callsOf,
  detailOf,
  POST,
  stubComposerApi,
  typeInto,
  variantRow,
} from "../../../test/support/composer-api";

// The composer's "Add to queue": the next free slot, another slot from the offered ones, or a time of the member's own.
afterEach(() => {
  vi.restoreAllMocks();
  closeApp();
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
const SLOTS = ["2026-12-07T08:00:00Z", "2026-12-14T08:00:00Z", "2026-12-21T08:00:00Z"];

interface Setup {
  queues?: unknown[];
  freeSlots?: () => Response;
  add?: (call: Call) => Response;
  /** Fields of the post detail beside the post itself. */
  top?: Record<string, unknown>;
}
async function open(setup: Setup = {}, locale: "en" | "ar" = "en") {
  const stub = stubComposerApi({
    channelList: () => channelPage(CHANNELS, null, []),
    answer: (call) => {
      if (call.method === "GET" && call.path === `posts/${POST}`)
        return detailOf([variantRow(CH.short, "Short words")], undefined, {}, undefined, setup.top);
      if (call.method === "GET" && call.path === "queues") return json({ data: setup.queues ?? [QUEUE] });
      if (call.path === "queues/queue-1/free-slots") {
        return (setup.freeSlots ?? (() => json({ data: { slots: SLOTS, horizon_days: 60 } })))();
      }
      if (call.method === "POST" && call.path === `posts/${POST}/queue`) {
        return (
          setup.add?.(call) ??
          json({
            data: {
              post_id: POST,
              queue_id: "queue-1",
              slot_at: SLOTS[0],
              variant_ids: ["v1"],
              due_at: SLOTS[0],
              outcome: "scheduled",
            },
          })
        );
      }
      return undefined;
    },
  });
  await openApp(`/w/w1/posts/${POST}/edit`, locale);
  await settle();
  return stub;
}
const press = async (id: string) => {
  await click(byId(id) as HTMLElement);
  await settle();
};
async function chooseQueue() {
  await press("queue-add");
  await press("queue-choose");
  await press("queue-choose-queue-1");
}

describe("add to queue in the composer", () => {
  it("shows the next free slot, adds at it, and then shows the slot the server answered", async () => {
    const stub = await open();
    await chooseQueue();
    expect(byId("queue-next-slot")?.textContent).toContain("Next free slot");
    await press("queue-add-confirm");
    expect(callsOf(stub, "POST", "/queue")[0]?.body).toEqual({ queue_id: "queue-1" });
    expect(byId("queue-added")?.textContent).toContain("Added to");
    expect(byId("queue-added")?.getAttribute("data-slot")).toBe("slot");
  });

  it("offers the free slots to choose another from and sends the one chosen", async () => {
    const stub = await open();
    await chooseQueue();
    await press("queue-mode-pick");
    const choices = [...document.querySelectorAll<HTMLElement>('[data-testid="queue-slot-choice"]')];
    expect(choices).toHaveLength(3);
    await click(choices[1] as HTMLElement);
    await press("queue-add-confirm");
    expect(callsOf(stub, "POST", "/queue")[0]?.body).toEqual({ queue_id: "queue-1", slot_at: SLOTS[1] });
  });

  it("names the zone of the slots it offers", async () => {
    await open();
    await chooseQueue();
    expect(byId("queue-next-slot")?.textContent).toContain(", Berlin");
    await press("queue-mode-pick");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Free slots (Berlin)");
  });

  it("a time of the member's own says it is not a slot", async () => {
    const stub = await open({
      add: () =>
        json({
          data: {
            post_id: POST,
            queue_id: "queue-1",
            slot_at: null,
            variant_ids: ["v1"],
            due_at: "2099-11-07T06:30:00Z",
            outcome: "scheduled",
          },
        }),
    });
    await chooseQueue();
    await press("queue-mode-date");
    typeInto(byId("queue-date") as HTMLInputElement, "2099-11-07T01:30");
    await settle();
    await press("queue-add-confirm");
    expect(callsOf(stub, "POST", "/queue")[0]?.body).toEqual({
      queue_id: "queue-1",
      local_due: "2099-11-07T01:30",
    });
    expect(byId("queue-added")?.textContent).toContain("not a slot");
    expect(byId("queue-added")?.getAttribute("data-slot")).toBe("none");
  });
});

// The workspace is in Africa/Cairo and the queue in Europe/Berlin.
describe("the zone of a time of the member's own", () => {
  it("names the workspace's zone on a time of the member's own, never the queue's", async () => {
    await open();
    await chooseQueue();
    await press("queue-mode-date");
    const label = (byId("queue-date") as HTMLInputElement).labels?.[0]?.textContent;
    expect(label).toContain("Cairo");
    expect(label).not.toContain("Berlin");
  });
});

describe("sending a queue add for approval", () => {
  it.each([false, true])(
    "with the box checked %s, require_approval is sent only when checked",
    async (checked) => {
      const stub = await open({ top: { can_ask_approval: true } });
      await chooseQueue();
      const box = byId("queue-add-panel")?.querySelector<HTMLInputElement>('input[type="checkbox"]');
      expect(box?.checked).toBe(false);
      if (checked) await click(box as HTMLElement);
      await press("queue-add-confirm");
      const body = callsOf(stub, "POST", "/queue")[0]?.body as { require_approval?: boolean };
      expect(body.require_approval).toBe(checked ? true : undefined);
    },
  );

  it("keeps the box ticked in the schedule section, so the queue asks for approval too", async () => {
    const stub = await open({ top: { can_ask_approval: true } });
    await click(byId("approval-ask")?.querySelector("input") as HTMLElement);
    await chooseQueue();
    const box = byId("queue-add-panel")?.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(box?.checked).toBe(true);
    await press("queue-add-confirm");
    expect(callsOf(stub, "POST", "/queue")[0]?.body).toEqual({
      queue_id: "queue-1",
      require_approval: true,
    });
  });

  it("names the reviewers after the panel's buttons once the box is ticked", async () => {
    const approval_reviewers = [
      { step_no: 1, kind: "members", min_approvals: 1, role_label: null, names: ["Sara"] },
    ];
    await open({ top: { can_ask_approval: true, approval_reviewers } });
    await chooseQueue();
    const panel = byId("queue-add-panel") as HTMLElement;
    const box = panel.querySelector<HTMLInputElement>('input[type="checkbox"]') as HTMLInputElement;
    await click(box);
    const list = panel.querySelector('[data-testid="approval-reviewers"]') as HTMLElement;
    const after = (byId("queue-add-confirm") as HTMLElement).compareDocumentPosition(list);
    expect(after & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(box.getAttribute("aria-describedby")).toContain(list.id);
  });

  it("has no box when the caller may not ask", async () => {
    await open();
    await chooseQueue();
    expect(byId("queue-add-panel")?.querySelector('input[type="checkbox"]')).toBeNull();
  });
});

describe("add to queue when it cannot be done", () => {
  it("says there is no free slot in the next 60 days and offers to add slots", async () => {
    await open({ freeSlots: () => refusal("unprocessable_content", 422, { reason: "no_free_slot" }) });
    await chooseQueue();
    expect(byId("queue-no-slot-peek")?.textContent).toContain("No free slot in the next 60 days.");
    expect(byId("queue-no-slot-peek")?.querySelector("a")?.getAttribute("href")).toMatch(/\/queues$/);
  });

  it("says a slot that was taken meanwhile is taken and asks for another", async () => {
    await open({ add: () => refusal("unprocessable_content", 422, { reason: "no_free_slot" }) });
    await chooseQueue();
    await press("queue-mode-pick");
    await click(document.querySelector('[data-testid="queue-slot-choice"]') as HTMLElement);
    await press("queue-add-confirm");
    expect(byId("queue-slot-taken")?.textContent).toContain("just taken");
  });

  it("says a queue that does not serve every channel cannot take the post", async () => {
    await open({ add: () => refusal("unprocessable_content", 422, { reason: "channel_not_in_queue" }) });
    await chooseQueue();
    await press("queue-add-confirm");
    expect(byId("queue-add-failed")?.getAttribute("data-reason")).toBe("channel_not_in_queue");
  });

  it("says other channels of the post still hold the slot, in both languages", async () => {
    await open({ add: () => refusal("conflict", 409, { reason: "queue_slot_shared" }) });
    await chooseQueue();
    await press("queue-add-confirm");
    expect(byId("queue-add-failed")?.textContent).toContain("still hold this queue's time");
    closeApp();
    await open({ add: () => refusal("conflict", 409, { reason: "queue_slot_shared" }) }, "ar");
    await chooseQueue();
    await press("queue-add-confirm");
    expect(byId("queue-add-failed")?.textContent).toContain("تشغل موعد هذه القائمة");
  });

  it("points a workspace with no queue to making one", async () => {
    await open({ queues: [] });
    await press("queue-add");
    expect(byId("queue-none")?.querySelector("a")?.getAttribute("href")).toMatch(/\/queues$/);
  });
});

describe("what a queue add answers about approval", () => {
  it("says why an add was refused in that reason's own words", async () => {
    await open({ add: () => refusal("conflict", 409, { reason: "no_eligible_approver" }) });
    await chooseQueue();
    await press("queue-add-confirm");
    expect(byId("queue-add-failed")?.textContent).toContain("No one else can approve this post");
  });

  it.each(["scheduled", "needs_approval"] as const)(
    "after an add that answers %s, says whether it waits for approval",
    async (outcome) => {
      const data = { post_id: POST, queue_id: "queue-1", slot_at: SLOTS[0], due_at: SLOTS[0] };
      await open({ add: () => json({ data: { ...data, variant_ids: ["v1"], outcome } }) });
      await chooseQueue();
      await press("queue-add-confirm");
      const said = document.body.textContent ?? "";
      expect(said.includes("It waits for approval before it goes out.")).toBe(outcome === "needs_approval");
      expect(byId("queue-added")).not.toBeNull();
    },
  );
});
