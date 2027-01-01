import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  click,
  closeApp,
  json,
  openApp,
  pick,
  refusal,
  settle,
  type,
  uuidWorkspaces,
} from "../../../test/support/app";
import { listRow, listTarget, POST_WS, postId, stubPostApi } from "../../../test/support/post-api";

// Chosen posts moved, labelled, deleted and brought back, with an outcome in words for every one.
afterEach(() => {
  vi.useRealTimers();
  closeApp();
});

const waiting = (due: string) =>
  listTarget({
    schedule_state: "scheduled",
    due_at: due,
    due_tz: "UTC",
    published_at: null,
    operation_state: null,
  });
const ROWS = [
  listRow(1, {
    status: "scheduled",
    targets: [waiting("2099-07-03T10:00:00+00:00"), waiting("2099-07-01T10:00:00+00:00")],
  }),
  listRow(2, { status: "scheduled", targets: [waiting("2099-07-02T10:00:00+00:00")] }),
  listRow(3, { status: "draft", targets: [] }),
];
const done = (n: number, more: object = {}) => ({ post_id: postId(n), outcome: "done", ...more });
const refused = (n: number, reason: string) => ({ post_id: postId(n), outcome: "refused", reason });
type Body = Record<string, unknown>;

const LABELS = () => json({ data: [{ id: "l1", name: "Summer", colour: "red", version: 1, post_count: 0 }] });

interface Setup {
  role?: string;
  rows?: () => typeof ROWS;
  labels?: () => Response;
  list?: (query: URLSearchParams) => Response;
  locale?: "ar";
}

async function visit(answer: (action: string, body: Body) => unknown[] | Response, setup: Setup = {}) {
  const sent: [string, Body][] = [];
  stubPostApi({
    workspaces: uuidWorkspaces(setup.role),
    postList:
      setup.list ?? (() => json({ data: (setup.rows ?? (() => ROWS))(), meta: { next_cursor: null } })),
    groupings: setup.labels ?? LABELS,
  });
  const inner = globalThis.fetch;
  vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
    const [, action] = /\/post-bulk\/(\w+)$/.exec(path) ?? [];
    if (action === undefined) return inner(path, init);
    const body = JSON.parse(String(init?.body)) as Body;
    sent.push([action, body]);
    const answered = answer(action, body);
    return Promise.resolve(answered instanceof Response ? answered : json({ data: { rows: answered } }));
  });
  const { host } = await openApp(`/w/${POST_WS}/posts`, setup.locale ?? "en");
  await settle();
  return { host, sent };
}
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const boxes = () => [...document.querySelectorAll<HTMLInputElement>('[data-testid="post-choose"] input')];
const chosen = () => boxes().filter((one) => one.checked).length;
const moveTo = (day: string) => type(byId("bulk-day") as HTMLInputElement, day);
const reasonOf = (id: string) => byId(id)?.parentElement?.textContent ?? "";
async function choose(...rows: number[]) {
  for (const row of rows) await click(boxes()[row] as HTMLInputElement);
}
async function press(id: string) {
  await click(byId(id) as HTMLElement);
  await settle();
}

describe("choosing posts", () => {
  it("shows a bar with the count once a post is chosen", async () => {
    await visit(() => []);
    expect(byId("bulk-bar")).toBeNull();
    await choose(0, 1);
    expect(byId("bulk-count")?.textContent).toBe("2 posts chosen");
  });

  it("is not offered to a viewer", async () => {
    await visit(() => [], { role: "viewer" });
    expect(boxes()).toHaveLength(0);
  });

  it("is dropped when the filter changes, so nothing out of sight is acted on", async () => {
    const { host } = await visit(() => [done(1)]);
    await choose(1);
    await press("bulk-delete");
    await press("bulk-delete-confirm");
    await choose(0, 1);
    pick(host, "Show", "Draft");
    await settle();
    expect([chosen(), byId("bulk-bar")]).toEqual([0, null]);
    expect(byId("bulk-results")).not.toBeNull();
    expect(byId("bulk-undo")).not.toBeNull();
  });
});

describe("a post that changed since it was loaded", () => {
  it("is read again, and the next move sends what the list shows now", async () => {
    let due = "2099-07-02T10:00:00+00:00";
    const rows = () => [listRow(2, { status: "scheduled", targets: [waiting(due)] })];
    const { sent } = await visit(
      () => {
        due = "2099-07-09T10:00:00+00:00";
        return [refused(2, "version_changed")];
      },
      { rows },
    );
    await choose(0);
    moveTo("2099-07-03");
    await press("bulk-move");
    await press("bulk-move");
    expect(sent.map(([, body]) => body.posts)).toEqual([
      [{ post_id: postId(2), first_due_at: "2099-07-02T10:00:00+00:00" }],
      [{ post_id: postId(2), first_due_at: "2099-07-09T10:00:00+00:00" }],
    ]);
  });
});

describe("a post of a later page that needs approval again", () => {
  it("is still sent by the confirm after the list is read again from its first page", async () => {
    const list = (query: URLSearchParams) =>
      query.has("cursor")
        ? json({ data: [ROWS[1]], meta: { next_cursor: null } })
        : json({ data: [ROWS[0]], meta: { next_cursor: "c2" } });
    const { sent } = await visit(
      (_action, body) =>
        body.confirm_approval_reset ? [done(2)] : [done(1), refused(2, "approval_reset_needs_confirm")],
      { list },
    );
    await press("posts-more");
    await choose(0, 1);
    moveTo("2099-07-02");
    await press("bulk-move");
    expect(byId("bulk-confirm-reset")?.textContent).toContain("1 post");
    await press("bulk-confirm-reset");
    expect(sent[1]?.[1]).toMatchObject({
      confirm_approval_reset: true,
      posts: [{ post_id: postId(2), first_due_at: "2099-07-02T10:00:00+00:00" }],
    });
  });
});

describe("a bulk call that does not go through", () => {
  const moved = async (answer: Response) => {
    await visit(() => answer);
    await choose(0);
    moveTo("2099-07-02");
    await press("bulk-move");
    return document.querySelector('[role="alert"]')?.textContent;
  };

  it("says why when the server refused it", async () => {
    expect(await moved(refusal("forbidden", 403))).toContain("You cannot make that change");
  });

  it("says it cannot tell only when the outcome is unknown", async () => {
    expect(await moved(refusal("internal_error", 500))).toContain("We could not tell what happened");
  });
});

describe("a button that cannot be used yet", () => {
  it("says what Move and Add label wait for", async () => {
    await visit(() => []);
    await choose(0);
    expect(reasonOf("bulk-move")).toContain("This is the day it already has");
    expect(reasonOf("bulk-label-add")).toContain("Choose a label first");
  });

  it.each([
    ["published", { schedule_state: "settled", published_at: "2026-12-01T10:00:00+00:00" }],
    ["being confirmed", { schedule_state: "settled", operation_state: "unknown_external_state" }],
  ])("turns Delete off, with the way, when every chosen post is %s", async (_name, state) => {
    const rows = () => [
      listRow(1, { status: "published", targets: [listTarget(state)] }),
      listRow(2, { status: "published", targets: [listTarget(state)] }),
      ...ROWS.slice(2),
    ];
    await visit(() => [], { rows });
    await choose(0);
    await choose(1);
    expect(byId("bulk-delete")?.getAttribute("aria-disabled")).toBe("true");
    expect(reasonOf("bulk-delete")).toContain("Delete from");
    // One that can go keeps the button ready: the others are refused one by one, as before.
    await choose(2);
    expect(byId("bulk-delete")?.getAttribute("aria-disabled")).toBeNull();
  });

  it("says that Move, Add label and Delete need the server when offline, and sends nothing", async () => {
    const { sent, host } = await visit(() => []);
    await choose(0);
    moveTo("2099-07-05");
    pick(host, "Label to add", "\u2068Summer\u2069");
    await settle();
    act(() => void window.dispatchEvent(new Event("offline")));
    for (const id of ["bulk-move", "bulk-label-add", "bulk-delete"]) {
      expect(byId(id)?.getAttribute("aria-disabled")).toBe("true");
      expect(reasonOf(id)).toContain("You are offline");
      await press(id);
    }
    act(() => void window.dispatchEvent(new Event("online")));
    expect([sent, byId("bulk-delete-confirm")]).toEqual([[], null]);
  });

  it("says the labels could not be read, and reads them again", async () => {
    // The label filter above the list reads them too.
    let broken = true;
    await visit(() => [], { labels: () => (broken ? refusal("internal_error", 500) : LABELS()) });
    await choose(0);
    expect(byId("bulk-label-failed")?.textContent).toContain("We could not read the labels");
    broken = false;
    await press("bulk-label-retry");
    expect(byId("bulk-label-add")).not.toBeNull();
  });
});

describe("moving chosen posts to a new day", () => {
  it("starts at the earliest post's day, and says the days before it can be confirmed", async () => {
    const { sent } = await visit(() => [done(1)]);
    await choose(0, 1);
    expect((byId("bulk-day") as HTMLInputElement).value).toBe("2099-07-01");
    expect(reasonOf("bulk-move")).toContain("This is the day it already has");
    moveTo("");
    expect(reasonOf("bulk-move")).toContain("Choose the new day first");
    moveTo("2099-06-28");
    expect(byId("bulk-move-days")?.textContent).toBe(
      "All chosen posts move 3 days earlier. Each keeps its own time of day.",
    );
    expect(sent).toEqual([]);
    await press("bulk-move");
    expect(sent[0]?.[1]).toMatchObject({ shift_days: -3 });
  });

  it("says of a moved post that it now waits for approval", async () => {
    await visit(() => [done(1, { state: "needs_approval" })]);
    await choose(0);
    moveTo("2099-07-02");
    await press("bulk-move");
    expect(byId("bulk-results")?.textContent).toContain("Moved, waiting for approval");
  });

  it("sends each with its earliest waiting time, says what happened, and keeps the refused ones chosen", async () => {
    const { sent } = await visit(() => [done(1), refused(2, "version_changed")]);
    await choose(0, 1, 2);
    moveTo("2099-07-04");
    await press("bulk-move");
    expect(sent).toEqual([
      [
        "reschedule",
        {
          shift_days: 3,
          posts: [
            { post_id: postId(1), first_due_at: "2099-07-01T10:00:00+00:00" },
            { post_id: postId(2), first_due_at: "2099-07-02T10:00:00+00:00" },
          ],
        },
      ],
    ]);
    const results = byId("bulk-results")?.textContent;
    expect(results).toContain("Post number 1: Done");
    expect(results).toContain("Post number 2: Someone changed this since you opened it.");
    expect(results).toContain("Post number 3: This post has no coming time to change.");
    expect(chosen()).toBe(2);
  });

  it("says which post a restore holds", async () => {
    await visit(() => [done(1), refused(2, "held_by_restore")]);
    await choose(0, 1);
    moveTo("2099-07-04");
    await press("bulk-move");
    expect(byId("bulk-results")?.textContent).toContain("Post number 2: This post is held after a restore.");
  });
});

describe("what follows a move, and adding a label", () => {
  it("asks before covered posts go back to approval, with their count, and sends only those", async () => {
    const { sent } = await visit((_action, body) =>
      body.confirm_approval_reset ? [done(2)] : [done(1), refused(2, "approval_reset_needs_confirm")],
    );
    await choose(0, 1);
    moveTo("2099-07-02");
    await press("bulk-move");
    expect(byId("bulk-confirm-reset")?.textContent).toContain("1 post");
    await press("bulk-confirm-reset");
    expect(sent[1]?.[1]).toMatchObject({
      confirm_approval_reset: true,
      posts: [{ post_id: postId(2) }],
    });
  });

  it("calls a post's label by the labels page's word in Arabic", async () => {
    await visit(() => [], { locale: "ar" });
    await choose(0);
    const said = `${byId("bulk-bar")?.textContent} ${reasonOf("bulk-label-add")}`;
    for (const words of ["التسمية المراد إضافتها", "أضف التسمية", "اختر تسمية أولًا."])
      expect(said).toContain(words);
  });

  it("adds a label to the chosen posts", async () => {
    const { sent, host } = await visit(() => [done(1), done(3)]);
    await choose(0, 2);
    pick(host, "Label to add", "\u2068Summer\u2069");
    await settle();
    await press("bulk-label-add");
    expect(sent).toEqual([["label", { post_ids: [postId(1), postId(3)], label_ids: ["l1"] }]]);
    expect(chosen()).toBe(0);
  });
});

describe("deleting chosen posts and undoing it", () => {
  const deleted = async (undo: unknown[]) => {
    const opened = await visit((action) => (action === "delete" ? [done(1), done(2)] : undo));
    await choose(0, 1);
    await press("bulk-delete");
    return opened;
  };

  it("says what the delete ends before it is confirmed", async () => {
    const { sent } = await deleted([]);
    const words = byId("bulk-delete-impact")?.textContent;
    expect(words).toContain("ten minutes");
    expect(words).toContain("approval");
    expect(words).toContain("Notices already sent stay");
    expect(sent).toEqual([]);
  });

  it("offers an undo and says which slot or time is gone", async () => {
    const { sent } = await deleted([
      done(1, { restored: "restored_as_draft", gone: "slot_taken" }),
      done(2, { restored: "needs_approval" }),
    ]);
    await press("bulk-delete-confirm");
    await press("bulk-undo");
    expect(sent[1]).toEqual(["undo", { post_ids: [postId(1), postId(2)] }]);
    const results = byId("bulk-results")?.textContent;
    expect(results).toContain("Post number 1: Back as a draft: its slot was taken");
    expect(results).toContain("Post number 2: Back, waiting for approval");
    expect(byId("bulk-undo")).toBeNull();
  });

  it.each([
    ["approval_ended", "Back as a draft: the approval it waited for has ended"],
    ["no_approver", "Back as a draft: nobody can approve it now"],
  ])("says why an undo left a draft: %s", async (gone, words) => {
    await deleted([done(1, { restored: "restored_as_draft", gone })]);
    await press("bulk-delete-confirm");
    await press("bulk-undo");
    expect(byId("bulk-results")?.textContent).toContain(`Post number 1: ${words}`);
  });

  it("moves focus to what the delete answered, as the bar is gone", async () => {
    await deleted([]);
    await press("bulk-delete-confirm");
    expect(byId("bulk-bar")).toBeNull();
    expect(document.activeElement).toBe(byId("bulk-answer"));
    expect(byId("bulk-answer")?.textContent).toContain("Post number 1: Done");
  });

  it("takes the offer away after ten minutes", async () => {
    await deleted([]);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await press("bulk-delete-confirm");
    expect(byId("bulk-undo")).not.toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(10 * 60_000));
    expect(byId("bulk-undo")).toBeNull();
  });
});

describe("the undo after more than one delete", () => {
  const all = (body: Body) => (body.post_ids as string[]).map((id) => ({ post_id: id, outcome: "done" }));

  it("keeps the first delete's offer when a second one adds to it", async () => {
    const { sent } = await visit((action, body) => (action === "delete" ? all(body) : []));
    for (const row of [0, 1]) {
      await choose(row);
      await press("bulk-delete");
      await press("bulk-delete-confirm");
    }
    await press("bulk-undo");
    expect(sent[2]).toEqual(["undo", { post_ids: [postId(1), postId(2)] }]);
  });

  it("sends a long undo in calls of at most 100 posts", async () => {
    const many = Array.from({ length: 101 }, (_, at) => done(at + 1));
    const { sent } = await visit((action, body) => (action === "delete" ? many : all(body)));
    await choose(0);
    await press("bulk-delete");
    await press("bulk-delete-confirm");
    await press("bulk-undo");
    const undone = sent.slice(1).map(([action, body]) => [action, (body.post_ids as string[]).length]);
    expect(undone).toEqual([
      ["undo", 100],
      ["undo", 1],
    ]);
    expect(byId("bulk-results")?.querySelectorAll("li")).toHaveLength(101);
    expect(byId("bulk-undo")).toBeNull();
  });
});
