import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { click, closeApp, json, openApp, pageOf, press, refusal, settle } from "../../../test/support/app";
import {
  CHANNEL_ONE,
  POST_WS,
  type PostApi,
  postId,
  stubPostApi,
  variantId,
} from "../../../test/support/post-api";

afterEach(closeApp);

const PATH = `/w/${POST_WS}/board`;
const COLUMNS = [
  "draft",
  "in_review",
  "changes_requested",
  "approved",
  "scheduled",
  "published",
  "needs_attention",
];
const workspace = (role: string) =>
  pageOf([
    {
      id: POST_WS,
      organization_id: "o1",
      name: "Acme Connect",
      slug: "acme-connect",
      role,
      archived_at: null,
      avatar: null,
      organization_type: "agency",
    },
  ]);

const target = (n: number, over: Record<string, unknown> = {}) => ({
  variant_id: variantId(n),
  channel_id: CHANNEL_ONE,
  locale: null,
  schedule_state: "scheduled",
  due_at: "2099-06-01T09:00:00Z",
  due_tz: "UTC",
  local_due: "2099-06-01T09:00",
  published_at: null,
  hold_reason: null,
  operation_state: "pending",
  actions: ["unschedule"],
  ...over,
});
const card = (n: number, over: Record<string, unknown> = {}) => ({
  id: postId(n),
  status: "scheduled",
  author_kind: "user",
  updated_at: "2026-12-01T10:00:00Z",
  excerpt: `Post number ${n}`,
  labels: [],
  published_count: 0,
  target_count: 1,
  targets: [target(n)],
  approval_covers: false,
  moves: [{ column: "draft", variant_ids: [variantId(n)] }],
  move_reason: null,
  ...over,
});
const review = (n: number, over: { status?: string; moves?: unknown[] } = {}) => ({
  ...card(n, {
    status: "in_review",
    targets: [target(n, { schedule_state: "needs_approval", actions: ["unschedule"] })],
    ...over,
  }),
  approval: {
    request_id: `req-${n}`,
    kind: "publish",
    step: 2,
    step_count: 3,
    stale: false,
    can_withdraw: true,
  },
});

type Cards = Partial<Record<string, unknown[]>>;
const board =
  (cards: Cards, policy = false): NonNullable<PostApi["board"]> =>
  (query) =>
    json({
      data: cards[query.get("column") ?? ""] ?? [],
      meta: { next_cursor: null, approval_policy: policy },
    });

async function visit(api: PostApi, locale: "en" | "ar" = "en") {
  const stub = stubPostApi({ workspaces: workspace("editor"), ...api });
  const opened = await openApp(PATH, locale);
  await settle();
  return { stub, ...opened };
}
const byId = (host: ParentNode, id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const all = (host: ParentNode, id: string) => [
  ...host.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`),
];
const column = (host: ParentNode, name: string) => byId(host, `board-column-${name}`);
const boardCalls = (stub: ReturnType<typeof stubPostApi>) =>
  stub.mock.calls
    .map(([url]) => new URL(url, "http://same-origin.invalid"))
    .filter((url) => url.pathname.endsWith("/board"))
    .map((url) => url.searchParams.get("column"));
const callsTo = (stub: ReturnType<typeof stubPostApi>, part: string) =>
  stub.mock.calls.filter(([url, init]) => url.includes(part) && init?.method === "POST");

// The keyboard path of the main task: Enter on Move to, an arrow inside the menu, Enter on the item.
async function chooseDraft(host: HTMLElement) {
  press(byId(host, "board-move") as HTMLElement, "Enter");
  await settle();
  const menu = document.querySelector<HTMLElement>('[role="menu"]');
  press(menu as HTMLElement, "ArrowDown");
  press(document.querySelector<HTMLElement>('[data-testid="board-move-draft"]') as HTMLElement, "Enter");
  await settle();
}

describe("the time of a card", () => {
  it.each([
    ["still to come", "2099-06-01T09:00:00Z", "Goes out"],
    ["passed when the column was read", "2020-06-01T09:00:00Z", "Was due"],
  ])("%s says %s", async (_when, due, phrase) => {
    const one = card(1, { targets: [target(1, { due_at: due })] });
    const { host } = await visit({ board: board({ scheduled: [one] }) });
    expect(byId(host, "board-card")?.textContent).toContain(phrase);
  });
});

describe("the Move to menu", () => {
  it.each([
    ["a movable post lists Draft and nothing else", card(1), ["Draft"]],
    [
      "a post that cannot move has no menu",
      card(2, { moves: [], move_reason: "post_published", status: "published" }),
      [],
    ],
  ])("%s", async (_what, one, items) => {
    const { host } = await visit({ board: board({ [(one as { status: string }).status]: [one] }) });
    expect(all(host, "board-card")).toHaveLength(1);
    const trigger = byId(host, "board-move");
    if (items.length === 0) return expect(trigger).toBeNull();
    press(trigger as HTMLElement, "Enter");
    await settle();
    expect([...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent)).toEqual(
      items,
    );
  });

  it("Enter, arrow, Enter asks first, then unschedules once with a key, busy until the server answers", async () => {
    let answer: (response: Response) => void = () => undefined;
    const { stub, host } = await visit({
      board: board({ scheduled: [card(1)] }),
      unschedule: () => new Promise<Response>((resolve) => (answer = resolve)),
    });
    await chooseDraft(host);
    expect(callsTo(stub, "/unschedule")).toHaveLength(0);
    expect(byId(document.body, "board-move-impact")?.textContent).toContain("becomes a draft");
    click(byId(document.body, "board-move-confirm") as HTMLElement);
    click(byId(document.body, "board-move-confirm") as HTMLElement);
    await settle();
    expect(byId(document.body, "board-move-confirm")?.getAttribute("aria-busy")).toBe("true");
    expect(column(host, "scheduled")?.querySelectorAll('[data-testid="board-card"]')).toHaveLength(1);
    const sent = callsTo(stub, "/unschedule");
    expect(sent).toHaveLength(1);
    const init = sent[0]?.[1];
    expect(JSON.parse(String(init?.body))).toEqual({ variant_ids: [variantId(1)] });
    expect(Object.keys((init?.headers ?? {}) as object)).toContain("Idempotency-Key");
    await act(async () => answer(json({ data: { post_id: postId(1), variant_ids: [variantId(1)] } })));
    await settle();
    expect(callsTo(stub, "/unschedule")).toHaveLength(1);
    expect(boardCalls(stub).slice(COLUMNS.length).sort()).toEqual(["draft", "scheduled"]);
  });
});

describe("a move that is refused or turned back", () => {
  it.each([
    ["conflict", 409, "post_in_flight", "being posted right now"],
    ["forbidden", 403, "not_requester", "Only the person who asked"],
  ])(
    "a move refused with %s shows its reason, keeps the card where it is and moves nothing",
    async (code, status, reason, words) => {
      const { host } = await visit({
        board: board({ scheduled: [card(1)] }),
        unschedule: () => refusal(code, status, { reason }),
      });
      await chooseDraft(host);
      click(byId(document.body, "board-move-confirm") as HTMLElement);
      await settle();
      expect(byId(document.body, "post-refusal")?.textContent).toContain(words);
      expect(column(host, "scheduled")?.querySelectorAll('[data-testid="board-card"]')).toHaveLength(1);
      expect(column(host, "draft")?.querySelectorAll('[data-testid="board-card"]')).toHaveLength(0);
    },
  );

  it("the confirm of a post in review says the approval request ends, and Cancel leaves everything as it was", async () => {
    const { stub, host } = await visit({ board: board({ in_review: [review(1)] }, true) });
    await chooseDraft(host);
    expect(byId(document.body, "board-move-impact")?.textContent).toContain("approval request ends");
    click(byId(document.body, "board-move-cancel") as HTMLElement);
    await settle();
    expect([callsTo(stub, "/unschedule"), byId(document.body, "board-move-confirm")]).toEqual([[], null]);
  });
});

describe("the columns and their states", () => {
  it("shows no skeleton at first and one after the delay, while a column is still loading", async () => {
    stubPostApi({ workspaces: workspace("editor"), board: () => new Promise<Response>(() => undefined) });
    const { host } = await openApp(PATH);
    await settle();
    const blocks = '[role="status"][aria-busy="true"] [aria-hidden="true"]';
    expect(host.querySelectorAll(blocks)).toHaveLength(0);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 400)));
    expect(host.querySelectorAll(blocks).length).toBeGreaterThan(0);
  });

  it("shows no column until every first read has ended", async () => {
    const { host } = await visit({
      board: (query) =>
        query.get("column") === "published"
          ? new Promise<Response>(() => undefined)
          : board({ draft: [card(1, { status: "draft", moves: [] })] })(query),
    });
    expect([byId(host, "board-state")?.dataset.state, all(host, "board-card")]).toEqual(["loading", []]);
    expect(column(host, "draft")).toBeNull();
  });

  it("keeps the placeholder over the columns until they have laid out, then shows them", async () => {
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((run) => frames.push(run));
    const { host } = await visit({ board: board({ draft: [card(1, { status: "draft", moves: [] })] }) });
    const area = byId(host, "board-area");
    const placeholder = () => host.querySelector('[role="status"][aria-busy="true"]');
    expect([area?.className.includes("invisible"), placeholder() !== null]).toEqual([true, true]);
    for (let frame = 0; frame < 3; frame++) {
      act(() => {
        for (const run of frames.splice(0)) run(0);
      });
    }
    expect([area?.className.includes("invisible"), placeholder()]).toEqual([false, null]);
    vi.restoreAllMocks();
  });

  it("a column that failed shows its own retry beside columns that did not", async () => {
    const { stub, host } = await visit({
      board: (query) =>
        query.get("column") === "published"
          ? refusal("internal_error", 500)
          : board({ draft: [card(1, { status: "draft", moves: [] })] })(query),
    });
    expect(byId(host, "board-column-published")?.dataset.state).toBe("failed");
    expect(all(host, "board-card")).toHaveLength(1);
    click(byId(host, "board-retry-published") as HTMLElement);
    await settle();
    expect(boardCalls(stub).filter((one) => one === "published")).toHaveLength(2);
  });
});

describe("Show more", () => {
  it("a column reads 20 cards, and Show more brings the rest with none doubled or lost", async () => {
    const cards = Array.from({ length: 25 }, (_, index) => card(index + 1));
    const asked: (string | null)[][] = [];
    const { host } = await visit({
      board: (query) => {
        if (query.get("column") !== "scheduled") return board({})(query);
        asked.push([query.get("limit"), query.get("cursor")]);
        // The later page starts with the last card already shown, as when the column changed between the two reads.
        const from = query.has("cursor") ? Number(query.get("cursor")) - 1 : 0;
        const to = from + Number(query.get("limit"));
        const next_cursor = to < cards.length ? String(to) : null;
        return json({ data: cards.slice(from, to), meta: { next_cursor, approval_policy: false } });
      },
    });
    expect(all(host, "board-card")).toHaveLength(20);
    (byId(host, "board-more-scheduled") as HTMLElement).focus();
    click(byId(host, "board-more-scheduled") as HTMLElement);
    await settle();
    expect(column(host, "scheduled")?.contains(document.activeElement)).toBe(true);
    expect(asked).toEqual([
      ["20", null],
      ["20", "20"],
    ]);
    const shown = all(host, "board-card").map((one) => one.textContent?.match(/Post number \d+/)?.[0]);
    expect(shown).toEqual(cards.map((one) => one.excerpt));
    expect(byId(host, "board-more-scheduled")).toBeNull();
  });
});

describe("the review columns and a column read again", () => {
  it("a column that could not be read again keeps its cards and says they may be out of date", async () => {
    let down = false;
    const { host } = await visit({
      board: (query) => (down ? refusal("internal_error", 500) : board({ scheduled: [card(1)] })(query)),
      unschedule: () => json({ data: { post_id: postId(1), variant_ids: [variantId(1)] } }),
    });
    await chooseDraft(host);
    down = true;
    click(byId(document.body, "board-move-confirm") as HTMLElement);
    await settle();
    const line = byId(host, "board-refresh-failed-scheduled");
    expect([line?.getAttribute("role"), line?.textContent]).toEqual([
      "status",
      "We could not refresh this column, so these posts may be out of date.",
    ]);
    expect(column(host, "scheduled")?.querySelectorAll('[data-testid="board-card"]')).toHaveLength(1);
  });

  it("says there are no posts at all once, not once for each column", async () => {
    const { host } = await visit({ board: board({}) });
    expect(byId(host, "board-state")?.dataset.state).toBe("empty");
    expect(all(host, "board-card")).toHaveLength(0);
  });

  it.each([
    ["no policy and no cards", {}, false, false],
    ["a policy and no cards", {}, true, true],
    [
      "a card and no policy",
      { changes_requested: [review(1, { status: "changes_requested" })] },
      false,
      true,
    ],
  ])("the review columns with %s are shown: %s", async (_what, cards, policy, shown) => {
    const { host } = await visit({ board: board({ ...cards, draft: [card(9, { moves: [] })] }, policy) });
    expect(column(host, "in_review") !== null || column(host, "changes_requested") !== null).toBe(shown);
    expect(column(host, "draft")).not.toBeNull();
  });
});

describe("what a Viewer and an offline browser can do", () => {
  it("a Viewer sees the cards, no menu and no withdraw, and is told why", async () => {
    const asked = review(1, { moves: [] });
    const { host } = await visit({
      workspaces: workspace("viewer"),
      board: board({ in_review: [{ ...asked, approval: { ...asked.approval, can_withdraw: false } }] }, true),
    });
    expect([all(host, "board-card").length, byId(host, "board-move"), byId(host, "board-withdraw")]).toEqual([
      1,
      null,
      null,
    ]);
    expect(byId(host, "board-readonly-note")).not.toBeNull();
  });

  it("offline, the move cannot be confirmed and says why", async () => {
    const { host } = await visit({ board: board({ scheduled: [card(1)] }) });
    await chooseDraft(host);
    act(() => void window.dispatchEvent(new Event("offline")));
    expect(byId(document.body, "board-move-confirm")?.getAttribute("aria-disabled")).toBe("true");
  });
});

describe("what a card shows", () => {
  it("an In review card shows its step and that it changed, and Withdraw says what ends then asks the server", async () => {
    const { stub, host } = await visit({
      board: board({ in_review: [{ ...review(1), approval: { ...review(1).approval, stale: true } }] }, true),
      withdraw: () => json({ data: { request_id: "req-1", state: "withdrawn" } }),
    });
    const text = byId(host, "board-card")?.textContent ?? "";
    expect(text).toContain("Step 2 of 3");
    expect(byId(host, "board-stale")).not.toBeNull();
    click(byId(host, "board-withdraw") as HTMLElement);
    await settle();
    expect(byId(document.body, "board-withdraw-impact")?.textContent).toContain("goes back to draft");
    click(byId(document.body, "board-withdraw-confirm") as HTMLElement);
    await settle();
    expect(callsTo(stub, "/approval-requests/req-1/withdraw")).toHaveLength(1);
    expect(boardCalls(stub).filter((one) => one === "in_review")).toHaveLength(2);
  });

  // What the request asks for decides the words, not the post's status: the last row's post still has a scheduled channel.
  it.each([
    ["publish", "in_review", "goes back to draft"],
    ["budget", "in_review", "goes back to draft"],
    ["edit", "published", "the published post stays as it is"],
    ["delete", "partially_published", "the published post stays as it is"],
    ["edit", "scheduled", "the published post stays as it is"],
  ])("Withdraw of a %s request on a %s card says %s", async (kind, status, words) => {
    const asked = review(1, { status });
    const { host } = await visit({
      board: board({ in_review: [{ ...asked, approval: { ...asked.approval, kind } }] }, true),
    });
    click(byId(host, "board-withdraw") as HTMLElement);
    await settle();
    expect(byId(document.body, "board-withdraw-impact")?.textContent).toContain(words);
  });
});

describe("the repeated actions of a card name their own card", () => {
  const drafts = [1, 2].map((n) => card(n, { status: "draft", approval_covers: true }));
  const names = (host: ParentNode, id: string) => all(host, id).map((one) => one.textContent ?? "");

  it.each([
    ["board-link-schedule", "Schedule"],
    ["board-link-submit", "Submit for approval"],
    ["board-move", "Move to"],
  ])("gives %s a name that holds its own post, so the two names differ", async (id, word) => {
    const { host } = await visit({ board: board({ draft: drafts }, true) });
    const found = names(host, id);
    expect(found).toHaveLength(2);
    expect(found[0]).toContain(word);
    expect(found[0]).toContain("Post number 1");
    expect(found[1]).toContain("Post number 2");
    expect(found[0]).not.toContain("Post number 2");
  });

  it("names a card with no text by the No text yet word", async () => {
    const { host } = await visit({
      board: board({ draft: [card(5, { status: "draft", excerpt: null })] }, true),
    });
    expect(names(host, "board-link-schedule")).toEqual(["Schedule No text yet"]);
    expect(names(host, "board-move")).toEqual(["Move to No text yet"]);
  });

  it("names the card in the Move to menu and in the Withdraw request button", async () => {
    const { host } = await visit({
      board: board({ draft: drafts, in_review: [review(3), review(4)] }, true),
    });
    press(all(host, "board-move")[1] as HTMLElement, "Enter");
    await settle();
    expect(document.querySelector('[role="menu"]')?.getAttribute("aria-label")).toContain("Post number 2");
    const withdraw = names(host, "board-withdraw");
    expect(withdraw[0]).toContain("Post number 3");
    expect(withdraw[1]).toContain("Post number 4");
  });
});

describe("what a draft and a stuck card show", () => {
  it("a draft links to the composer for Schedule, and for Submit for approval only when a policy covers it", async () => {
    const { host } = await visit({
      board: board({
        draft: [
          card(1, { status: "draft", moves: [], approval_covers: true }),
          card(2, { status: "draft", moves: [], approval_covers: false }),
        ],
      }),
    });
    const [covered, plain] = all(host, "board-card");
    const links = (el: HTMLElement | undefined, id: string) =>
      all(el as HTMLElement, id).map((a) => [a.textContent, a.getAttribute("href")]);
    const edit = `/w/${POST_WS}/posts/${postId(1)}/edit`;
    expect([links(covered, "board-link-schedule"), links(covered, "board-link-submit")]).toEqual([
      [["Schedule Post number 1", edit]],
      [["Submit for approval Post number 1", edit]],
    ]);
    expect([
      all(plain as HTMLElement, "board-link-schedule").length,
      all(plain as HTMLElement, "board-link-submit").length,
    ]).toEqual([1, 0]);
  });

  it.each([
    ["post_in_flight", "being sent right now"],
    ["not_requester", "Only the person who asked"],
  ])("a card that cannot move says why in words (%s)", async (reason, words) => {
    const { host } = await visit({
      board: board({
        needs_attention: [card(1, { status: "partially_published", moves: [], move_reason: reason })],
      }),
    });
    expect(byId(host, "board-card")?.textContent).toContain(words);
  });

  it.each(["left", "right", "ml-", "mr-", "pl-", "pr-", "text-left", "text-right", "float-"])(
    "uses no physical direction in its classes (%s)",
    async (physical) => {
      const { host } = await visit({
        board: board({ scheduled: [card(1)], in_review: [review(2)] }, true),
      });
      expect(all(host, "board-card")).toHaveLength(2);
      const classes = [...host.querySelectorAll("[class]")]
        .map((el) => el.getAttribute("class") ?? "")
        .join(" ");
      expect(
        classes.split(/\s+/).filter((name) => name.startsWith(physical) || name.includes(`-${physical}`)),
      ).toEqual([]);
    },
  );

  it("reads in Arabic with the columns named in Arabic", async () => {
    const { host } = await visit(
      { board: board({ draft: [card(1, { status: "draft", moves: [] })] }) },
      "ar",
    );
    expect(column(host, "draft")?.textContent).toContain("مسودة");
    expect(host.querySelector("h1")?.textContent).toBe("اللوحة");
  });
});
