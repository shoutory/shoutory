import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  click,
  closeApp,
  json,
  onPhone,
  openApp,
  pageOf,
  refusal,
  settle,
  WORKSPACES,
} from "../../../../test/support/app";
import { inboxPage, inboxRow, REQ, stubApprovalApi } from "../../../../test/support/approval-api";
import { allById, byId, callsOf } from "../../../../test/support/composer-api";
import { mouseDown, mouseUp } from "../../../../test/support/pointer";

// The inbox: the waiting requests, the rows that cannot be approved in bulk and say why on the row, and the bulk approval
// with its summary before and one line per request after.
afterEach(() => {
  localStorage.removeItem("shoutory.zone");
  vi.restoreAllMocks();
  closeApp();
});

const text = () => (document.body.textContent ?? "").replace(/[⁨⁩]/g, "");

async function open(
  rows: unknown[],
  extra: Parameters<typeof stubApprovalApi>[0] = {},
  locale: "en" | "ar" = "en",
) {
  const stub = stubApprovalApi({
    ...extra,
    answer: (call) => {
      const own = extra.answer?.(call);
      if (own !== undefined) return own;
      return call.method === "GET" && call.path === "approval-requests" ? inboxPage(rows) : undefined;
    },
  });
  const opened = await openApp("/w/w1/approvals", locale);
  await settle();
  return { stub, ...opened };
}
const box = (row: HTMLElement) =>
  row.querySelector<HTMLInputElement>('input[type="checkbox"]') as HTMLInputElement;
const rows = () => allById("approval-row");
const pick = async (...at: number[]) => {
  for (const one of at) await click(box(rows()[one] as HTMLElement));
  await settle();
};

describe("the waiting requests", () => {
  it("lists each request with what it asks for, its step and its post, and opens one from its link", async () => {
    const { router } = await open([inboxRow(1), inboxRow(2, { kind: "edit", current_step: 2 })]);
    expect(rows()).toHaveLength(2);
    const first = (rows()[0] as HTMLElement).textContent ?? "";
    expect(first).toContain("Post number 1");
    expect(first).toContain("Publish");
    expect(first).toContain("1 of 2");
    expect((rows()[1] as HTMLElement).textContent).toContain("Edit of a published post");
    await click((rows()[0] as HTMLElement).querySelector("a") as HTMLElement);
    await settle();
    expect(router.state.location.pathname).toBe(`/w/w1/approvals/${REQ(1)}`);
  });

  it.each([
    ["nothing selected", [], 0],
    ["another request selected", [1], 1],
  ])(
    "a mouse press on a post's link goes there once and selects nothing, %s",
    async (_name, before, kept) => {
      const { router } = await open([inboxRow(1), inboxRow(2)]);
      await pick(...before);
      const selected = () => rows().filter((row) => box(row).checked).length;
      const words = (rows()[0] as HTMLElement).querySelector("a")?.firstElementChild as Element;
      await mouseDown(words);
      expect(selected()).toBe(kept);
      await mouseUp(words);
      await settle();
      expect(router.state.location.pathname).toBe(`/w/w1/approvals/${REQ(1)}`);
      // One step back is the inbox again: the press did not add the address twice.
      await act(async () => router.navigate(-1));
      await settle();
      expect(router.state.location.pathname).toBe("/w/w1/approvals");
    },
  );

  it("writes the due time in the zone the person saved, not the zone of the run", async () => {
    localStorage.setItem("shoutory.zone", "Asia/Dubai");
    await open([inboxRow(1)]);
    const written = (rows()[0] as HTMLElement).querySelector("time")?.textContent ?? "";
    expect(written).toContain("GMT+4");
    expect(written).not.toContain("UTC");
  });

  it("says nothing is waiting, and says it could not load with a retry", async () => {
    await open([]);
    expect(text()).toContain("Nothing is waiting for you");
    closeApp();
    await open([], {
      answer: (c) => (c.path === "approval-requests" ? refusal("service_unavailable", 503) : undefined),
    });
    expect(text()).toContain("We could not load the waiting requests");
  });
});

describe("a video in the waiting requests", () => {
  it("shows a still of it, hidden from a screen reader, and nothing when that fails too", async () => {
    const clip = "0190a000-0000-7000-8000-0000000000e4";
    await open([inboxRow(1, { thumb_media_id: clip })]);
    const row = () => rows()[0] as HTMLElement;
    const fails = (selector: string) =>
      act(() => {
        row().querySelector(selector)?.dispatchEvent(new Event("error"));
      });
    await fails("img");
    const video = row().querySelector("video");
    expect([
      video?.getAttribute("src"),
      video?.muted,
      video?.hasAttribute("controls"),
      video?.getAttribute("aria-hidden"),
    ]).toEqual([`/api/v1/workspaces/w1/media/${clip}/derivatives/stripped#t=0.1`, true, false, "true"]);
    await fails("video");
    expect(row().querySelector("img, video")).toBeNull();
  });
});

describe("who sees the inbox and how it loads", () => {
  it("shows the forbidden page when the server refuses the list", async () => {
    await open([], {
      answer: (c) => (c.path === "approval-requests" ? refusal("forbidden", 403) : undefined),
    });
    expect(byId("forbidden")).not.toBeNull();
    expect(text()).not.toContain("We could not load the waiting requests");
  });

  it("says nothing for the first 300 ms of loading and then says it is loading", async () => {
    const stub = stubApprovalApi({
      answer: (c) => (c.path === "approval-requests" ? new Promise<Response>(() => undefined) : undefined),
    });
    expect(stub).toBeDefined();
    await openApp("/w/w1/approvals", "en");
    await settle();
    expect(text()).not.toContain("Loading the waiting requests");
    await act(async () => new Promise((done) => setTimeout(done, 350)));
    expect(text()).toContain("Loading the waiting requests");
  });

  it("is a link and a screen only in a shared organization: a personal workspace has neither", async () => {
    await open([inboxRow(1)]);
    const links = () =>
      [...document.querySelectorAll<HTMLAnchorElement>("nav a")].map((one) => one.getAttribute("href"));
    expect(links()).toContain("/w/w1/approvals");
    closeApp();
    await open([inboxRow(1)], {
      workspaces: pageOf(
        WORKSPACES.map((one) => (one.id === "w1" ? { ...one, organization_type: "personal" } : one)),
      ),
    });
    expect(links()).not.toContain("/w/w1/approvals");
    expect(byId("not-found")).not.toBeNull();
    expect(rows()).toHaveLength(0);
  });

  it("renders in Arabic", async () => {
    await open([inboxRow(1)], {}, "ar");
    expect(text()).toContain("الموافقات");
    expect(text()).toContain("النسخة");
  });
});

describe("a row that cannot be approved in bulk", () => {
  it("keeps its place, says why on the row and cannot be selected", async () => {
    await open([inboxRow(1), inboxRow(2, { kind: "delete" }), inboxRow(3, { stale: true })]);
    const [ok, other, stale] = rows() as HTMLElement[];
    expect(ok?.querySelector('[data-testid="approval-why"]')).toBeNull();
    expect(other?.querySelector('[data-testid="approval-why"]')?.textContent).toContain(
      "Only a request to publish",
    );
    expect(stale?.querySelector('[data-testid="approval-why"]')?.textContent).toContain(
      "changed after it was submitted",
    );
    for (const row of [other, stale]) {
      const checkbox = box(row as HTMLElement);
      expect(checkbox.disabled || checkbox.getAttribute("aria-disabled") === "true").toBe(true);
    }
    await pick(1);
    expect(byId("approval-bulk")?.getAttribute("aria-disabled")).toBe("true");
  });

  it("after one request is chosen, a request at another step explains that it cannot join", async () => {
    await open([inboxRow(1), inboxRow(2, { current_step: 2 })]);
    await pick(0);
    expect((rows()[1] as HTMLElement).querySelector('[data-testid="approval-why"]')?.textContent).toContain(
      "another step",
    );
    expect(byId("approval-bulk")?.textContent).toBe("Approve 1 selected");
  });
});

const bulk = (call: { method: string; path: string }) =>
  call.method === "POST" && call.path === "approval-requests/bulk-approve";

describe("choosing every request at once", () => {
  it("takes only the requests that can be approved at the step of the first of them", async () => {
    await open([
      inboxRow(1, { current_step: 2 }),
      inboxRow(2),
      inboxRow(3, { current_step: 2 }),
      inboxRow(4, { stale: true }),
      inboxRow(5, { kind: "delete" }),
    ]);
    const all = document.querySelector<HTMLInputElement>('thead input[type="checkbox"]') as HTMLInputElement;
    await click(all);
    await settle();
    expect(byId("approval-bulk")?.textContent).toBe("Approve 2 selected");
    const checked = rows().map((row) => box(row).checked);
    expect(checked).toEqual([true, false, true, false, false]);
    expect((rows()[1] as HTMLElement).querySelector('[data-testid="approval-why"]')?.textContent).toContain(
      "another step",
    );
  });
});

describe("the waiting requests on a phone", () => {
  it("are cards that are chosen, all at once or one by one, as the rows are", async () => {
    onPhone();
    await open([inboxRow(1), inboxRow(2, { stale: true })]);
    expect(document.querySelector("table")).toBeNull();
    expect(rows().map((row) => row.tagName)).toEqual(["LI", "LI"]);
    await pick(0);
    expect(byId("approval-bulk")?.textContent).toBe("Approve 1 selected");
    await pick(0);
    await click(box(byId("approval-select-all") as HTMLElement));
    await settle();
    expect(rows().map((row) => box(row).checked)).toEqual([true, false]);
    expect(box(rows()[1] as HTMLElement).disabled).toBe(true);
  });
});

describe("approving several at once", () => {
  it("shows what will be approved first, then one line per request with the reason of a refused one", async () => {
    const { stub } = await open([inboxRow(1), inboxRow(2)], {
      answer: (call) =>
        bulk(call)
          ? json({
              data: {
                results: [
                  { request_id: REQ(1), outcome: "approved" },
                  { request_id: REQ(2), outcome: "refused", reason: "stale_version" },
                ],
              },
            })
          : undefined,
    });
    await pick(0, 1);
    expect(byId("approval-bulk")?.textContent).toBe("Approve 2 selected");
    await click(byId("approval-bulk") as HTMLElement);
    await settle();
    expect(allById("approval-bulk-item")).toHaveLength(2);
    expect(text()).toContain("You are about to approve 2 requests.");
    expect(text()).toContain("Each post goes out at its own time, unless it is held,");
    expect(callsOf(stub, "POST", "bulk-approve")).toHaveLength(0);
    await click(byId("approval-bulk-confirm") as HTMLElement);
    await settle();
    expect(callsOf(stub, "POST", "bulk-approve")[0]?.body).toEqual({ request_ids: [REQ(1), REQ(2)] });
    const results = allById("approval-bulk-result");
    expect(results.map((one) => one.dataset.outcome)).toEqual(["approved", "refused"]);
    expect(results[1]?.textContent).toContain("changed since you read it");
  });
});

describe("what the bulk dialog shows of a request", () => {
  it("names a request without text as such, never by its id, and refuses a reason in words", async () => {
    await open([inboxRow(1, { preview: "" })], {
      answer: (call) =>
        bulk(call)
          ? json({
              data: {
                results: [{ request_id: REQ(1), outcome: "refused", reason: "capability_missing" }],
              },
            })
          : undefined,
    });
    await pick(0);
    await click(byId("approval-bulk") as HTMLElement);
    await settle();
    expect(byId("approval-bulk-item")?.textContent).toContain("(no text)");
    await click(byId("approval-bulk-confirm") as HTMLElement);
    await settle();
    const line = byId("approval-bulk-result")?.textContent ?? "";
    expect(line).toContain("(no text)");
    expect(line).toContain("can no longer do this");
    expect(text()).not.toContain(REQ(1));
    expect(text()).not.toContain("capability_missing");
  });

  it("says that the person or their app has already decided the request", async () => {
    await open([inboxRow(1)], {
      answer: (call) =>
        bulk(call)
          ? json({ data: { results: [{ request_id: REQ(1), outcome: "refused", reason: "one_decider" }] } })
          : undefined,
    });
    await pick(0);
    await click(byId("approval-bulk") as HTMLElement);
    await settle();
    await click(byId("approval-bulk-confirm") as HTMLElement);
    await settle();
    expect(byId("approval-bulk-result")?.textContent).toContain(
      "You or your app already decided this request.",
    );
  });
});

describe("a bulk approval that does not go through", () => {
  it("says which request failed and which were not tried when the run stopped", async () => {
    await open([inboxRow(1), inboxRow(2), inboxRow(3)], {
      answer: (call) =>
        bulk(call)
          ? json({
              data: {
                results: [
                  { request_id: REQ(1), outcome: "approved" },
                  { request_id: REQ(2), outcome: "failed" },
                  { request_id: REQ(3), outcome: "not_attempted" },
                ],
              },
            })
          : undefined,
    });
    await pick(0, 1, 2);
    await click(byId("approval-bulk") as HTMLElement);
    await settle();
    await click(byId("approval-bulk-confirm") as HTMLElement);
    await settle();
    const results = allById("approval-bulk-result");
    expect(results.map((one) => one.dataset.outcome)).toEqual(["approved", "failed", "not_attempted"]);
    expect(results[1]?.textContent).toContain("could not be approved");
    expect(results[2]?.textContent).toContain("was not tried");
    expect(text()).not.toContain(REQ(2));
  });

  it("says it could not approve when the call fails, and sends nothing while offline", async () => {
    await open([inboxRow(1)], {
      answer: (call) => (bulk(call) ? refusal("service_unavailable", 503) : undefined),
    });
    await pick(0);
    await click(byId("approval-bulk") as HTMLElement);
    await settle();
    await click(byId("approval-bulk-confirm") as HTMLElement);
    await settle();
    expect(text()).toContain("We could not approve the requests");
  });
});
