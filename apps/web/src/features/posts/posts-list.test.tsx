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
  uuidWorkspaces,
} from "../../../test/support/app";
import { typeInto } from "../../../test/support/composer-api";
import {
  CHANNEL_ONE,
  CHANNEL_TWO,
  listRow,
  listTarget,
  POST_WS,
  type PostApi,
  postId,
  stubPostApi,
  variantId,
} from "../../../test/support/post-api";

afterEach(closeApp);

const PATH = `/w/${POST_WS}/posts`;
const page = (rows: unknown[], next: string | null = null) =>
  json({ data: rows, meta: { next_cursor: next } });

// The list is read a day before the due times below, save where a row says its time has passed.
async function visit(api: PostApi = {}, locale: "en" | "ar" = "en", path = PATH) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime("2026-11-30T07:00:00.000Z");
  const stub = stubPostApi({ workspaces: uuidWorkspaces(), ...api });
  const opened = await openApp(path, locale);
  await settle();
  return { stub, ...opened };
}
const byId = (host: ParentNode, id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const all = (host: ParentNode, id: string) => [
  ...host.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`),
];
const state = (host: ParentNode) => byId(host, "posts-state")?.dataset.state;
const listCalls = (stub: ReturnType<typeof stubPostApi>) =>
  stub.mock.calls
    .map(([url]) => new URL(url, "http://same-origin.invalid"))
    .filter((url) => url.pathname.endsWith("/posts"));

const target = (n: number, change: Record<string, unknown> = {}) =>
  listTarget({ variant_id: variantId(n), ...change });

describe("the posts list rows", () => {
  it("shows the excerpt as a link to the post, the author kind and the status word of each target", async () => {
    const { host } = await visit({
      postList: () => page([listRow(1, { excerpt: "Launch day <b>text</b>" })]),
    });
    const [row] = all(host, "post-row");
    const link = row?.querySelector<HTMLAnchorElement>("a");
    expect(link?.getAttribute("href")).toBe(`${PATH}/${postId(1)}`);
    expect(link?.textContent).toBe("Launch day <b>text</b>");
    expect(row?.querySelector("b")).toBeNull();
    expect(row?.textContent).toContain("Member");
    expect(row?.textContent).toContain("Acme Page");
    expect(row?.textContent).toContain("Published");
  });
});

describe("the names on a posts list row", () => {
  it("names the channel by the list's own answer where the channels cannot be read", async () => {
    const { host } = await visit({
      channelList: () => refusal("forbidden", 403),
      postList: () => page([listRow(1, { targets: [target(1, { channel_name: "Shop front" })] })]),
    });
    expect(byId(host, "post-target")?.textContent).toContain("Shop front");
    expect(byId(host, "post-target")?.textContent).not.toContain("a channel");
  });

  it("names the author, not only the kind", async () => {
    const { host } = await visit({ postList: () => page([listRow(1, { author_name: "Mona Adel" })]) });
    expect(byId(host, "post-row")?.textContent).toContain("Mona Adel");
  });
});

describe("the time of a post that is out", () => {
  it.each([
    ["a person's word", { confirmed_by_person: true }, "Confirmed as published"],
    ["the network's answer", {}, "Published"],
  ])("is named as %s", async (_name, change, named) => {
    const targets = [target(1, { published_at: "2026-11-20T09:00:00.000Z" })];
    const { host } = await visit({ postList: () => page([listRow(1, { targets, ...change })]) });
    expect(host.textContent).toContain(`${named} November 20`);
  });
});

describe("whose words a row shows", () => {
  it.each([
    ["channels whose texts differ", { excerpt_channel_id: listTarget().channel_id }, true],
    ["one text for all", {}, false],
  ])("says the channel for %s", async (_name, change, said) => {
    const { host } = await visit({
      postList: () => page([listRow(1, { targets: [target(1, { channel_name: "Shop front" })], ...change })]),
    });
    expect(byId(host, "post-excerpt-of") !== null).toBe(said);
  });
});

describe("the export of the posts list", () => {
  it.each([
    ["", "en", "?language=en"],
    ["?show=scheduled", "en", "?status=scheduled&language=en"],
    ["", "ar", "?language=ar"],
  ] as const)(
    "offers the file of the filter in force (%s) in the screen's language (%s)",
    async (query, locale, sent) => {
      const { host } = await visit({ postList: () => page([listRow(1)]) }, locale, `${PATH}${query}`);
      expect(byId(host, "posts-export")?.getAttribute("href")).toBe(
        `/api/v1/workspaces/${POST_WS}/posts-csv${sent}`,
      );
      expect(host.textContent).toContain(locale === "en" ? "Importing the file makes new posts" : "استيراد");
    },
  );

  const brokenBody = () =>
    new Response(new ReadableStream({ start: (body) => body.error(new TypeError("broke off")) }), {
      status: 200,
    });

  it.each([
    [
      "too many posts",
      () => refusal("unprocessable_content", 422, { reason: "export_too_large" }),
      "Narrow the list with a filter",
    ],
    ["another reason", () => refusal("validation_failed", 422, { reason: "range_too_long" }), "The range"],
    ["a server's failure", () => refusal("internal_error", 500), "We could not make the file"],
    ["a body that breaks off", brokenBody, "We could not make the file"],
  ])("says on the screen why no file came: %s", async (_why, answer, words) => {
    const { host } = await visit({ postList: () => page([listRow(1)]) });
    vi.stubGlobal("fetch", () => Promise.resolve(answer()));
    click(byId(host, "posts-export") as HTMLElement);
    await settle();
    expect(byId(host, "posts-export-failed")?.textContent).toContain(words);
    expect(byId(host, "posts-export")?.getAttribute("aria-busy")).toBe("false");
  });
});

const search = async (host: HTMLElement, text: string) => {
  typeInto(byId(host, "posts-search") as HTMLInputElement, text);
  click(byId(host, "posts-search-submit") as HTMLElement);
  await settle();
};

describe("the search field of the posts list", () => {
  it("sends the folded-word query as typed and keeps it in the address, so a reload shows the same list", async () => {
    const { stub, host } = await visit({
      postList: (query) => page(query.get("q") === null ? [listRow(1), listRow(2)] : [listRow(2)]),
    });
    await search(host, "أحمد");
    expect(listCalls(stub).map((url) => url.searchParams.get("q"))).toEqual([null, "أحمد"]);
    expect(all(host, "post-row")).toHaveLength(1);
  });

  it("opens with the search the address holds, in the field and in the first read", async () => {
    const { stub, host } = await visit({ postList: () => page([listRow(1)]) }, "en", `${PATH}?q=launch`);
    expect(listCalls(stub).map((url) => url.searchParams.get("q"))).toEqual(["launch"]);
    expect((byId(host, "posts-search") as HTMLInputElement).value).toBe("launch");
  });

  it.each([
    ["is trimmed", "%20%20launch%20", "launch"],
    ["is cut to 64 characters", `${"x".repeat(70)}`, "x".repeat(64)],
    ["of blanks only is no search", "%20%20", null],
  ])("a search in the address that %s is read that way", async (_what, raw, sent) => {
    const { stub } = await visit({ postList: () => page([listRow(1)]) }, "en", `${PATH}?q=${raw}`);
    expect(listCalls(stub).map((url) => url.searchParams.get("q"))).toEqual([sent]);
  });

  it("shows the list again when the search is cleared", async () => {
    const { stub, host } = await visit({ postList: () => page([listRow(1)]) });
    await search(host, "launch");
    click(byId(host, "posts-search-clear") as HTMLElement);
    await settle();
    expect(listCalls(stub).map((url) => url.searchParams.get("q"))).toEqual([null, "launch", null]);
  });

  it.each(["en", "ar"] as const)(
    "shows its loading, no-match and error states with their own words, in %s",
    async (language) => {
      let answer: () => Promise<Response> | Response = () => page([listRow(1)]);
      const { host } = await visit({ postList: () => answer() as Response }, language);
      answer = () => new Promise<Response>(() => undefined);
      await search(host, "xyz");
      expect(state(host)).toBe("loading");
      answer = () => page([]);
      await search(host, "no-such-word");
      expect(state(host)).toBe("filtered");
      expect(byId(host, "posts-search-empty")).not.toBeNull();
      expect(host.textContent).toContain(
        language === "en" ? "No posts match your search" : "لا توجد منشورات تطابق بحثك",
      );
      answer = () => refusal("internal_error", 500);
      await search(host, "boom");
      expect(state(host)).toBe("failed");
      expect((byId(host, "posts-search") as HTMLInputElement).value).toBe("boom");
    },
  );
});

describe("searching with no connection", () => {
  it("is unavailable with the reason, and keeps the rows on screen", async () => {
    const { stub, host } = await visit({ postList: () => page([listRow(1)]) });
    act(() => void window.dispatchEvent(new Event("offline")));
    await search(host, "launch");
    expect(byId(host, "posts-search-submit")?.getAttribute("aria-disabled")).toBe("true");
    expect(host.textContent).toContain("You are offline");
    expect(listCalls(stub)).toHaveLength(1);
    expect(all(host, "post-row")).toHaveLength(1);
    act(() => void window.dispatchEvent(new Event("online")));
    expect(byId(host, "posts-search-submit")?.getAttribute("aria-disabled")).toBeNull();
  });
});

describe("the language of a target in the list", () => {
  it("shows the language of a target that has one, beside its channel, and nothing for one that has none", async () => {
    const { host } = await visit({
      postList: () =>
        page([listRow(1, { targets: [target(1, { locale: "ar" }), target(2, { locale: null })] })]),
    });
    const [arabic, plain] = all(host, "post-target");
    expect(byId(arabic as HTMLElement, "target-locale")?.textContent).toBe("ar");
    expect(byId(plain as HTMLElement, "target-locale")).toBeNull();
  });
});

describe("the status word of a target in the list", () => {
  it("reads from the same words as the post page, in both languages", async () => {
    const api = {
      postList: () =>
        page([
          listRow(1, {
            status: "draft",
            targets: [target(1, { operation_state: "needs_human", published_at: null })],
          }),
        ]),
    };
    const english = await visit(api);
    expect(all(english.host, "post-target")[0]?.textContent).toContain("Needs your check");
    closeApp();
    const arabic = await visit(api, "ar");
    expect(all(arabic.host, "post-target")[0]?.textContent).toContain("يحتاج إلى تحققك");
  });
});

describe("the summary of a row", () => {
  it.each<[string, unknown[], string | null]>([
    ["one target of one", [target(1)], null],
    ["four targets of four", [1, 2, 3, 4].map((n) => target(n)), "4 of 4 published"],
    [
      "two of four published",
      [
        target(1),
        target(2),
        target(3, { operation_state: "pending", published_at: null }),
        target(4, { operation_state: "failed", published_at: null }),
      ],
      "2 of 4 published",
    ],
    [
      "one published and one being removed",
      [target(1), target(2, { presence: "removal_pending" })],
      "1 of 2 published",
    ],
  ])("%s", async (_name, targets, line) => {
    const { host } = await visit({ postList: () => page([listRow(1, { targets })]) });
    const summary = byId(host, "post-summary");
    if (line === null) expect(summary).toBeNull();
    else expect(summary?.textContent).toContain(line);
  });
});

describe("the headline of a row", () => {
  it.each<[string, Record<string, unknown>[], string]>([
    ["every target live", [{}, {}], "Published"],
    ["one still waiting", [{}, { operation_state: "pending", published_at: null }], "Scheduled"],
    [
      "one waiting for approval",
      [{ operation_state: null, schedule_state: "needs_approval", published_at: null }],
      "In review",
    ],
    ["one needing a check", [{}, { operation_state: "needs_human", published_at: null }], "Needs attention"],
    ["one failed", [{}, { operation_state: "failed", published_at: null }], "Partly published"],
    ["all failed", [{ operation_state: "failed", published_at: null }], "Failed"],
    ["all missed", [{ operation_state: "missed", published_at: null }], "Missed"],
    ["one sending", [{}, { operation_state: "dispatching", published_at: null }], "Publishing"],
  ])("the headline with %s is %s, and Published only with every target live", async (_n, changes, word) => {
    const targets = changes.map((change, n) => target(n + 1, change));
    const { host } = await visit({ postList: () => page([listRow(1, { targets })]) });
    expect(byId(host, "post-headline")?.textContent).toBe(word);
  });
});

describe("the headline of a row whose request ended", () => {
  const waits = { operation_state: null, schedule_state: "needs_approval", published_at: null };
  it.each([
    ["changes_requested", "changes_requested", "Changes requested"],
    ["rejected", "changes_requested", "Rejected"],
    ["no_approver", "in_review", "Nobody can approve this post"],
  ])("says why: %s", async (kind, status, word) => {
    const approval_notice = { kind, request_id: "r1" };
    const row = listRow(1, { status, targets: [target(1, waits)], approval_notice });
    const { host } = await visit({ postList: () => page([row]) });
    expect(byId(host, "post-headline")?.textContent).toBe(word);
  });
});

describe("a channel with a newer change not sent yet", () => {
  it("is marked in its row", async () => {
    const targets = [target(1, { unscheduled_change: true }), target(2)];
    const { host } = await visit({ postList: () => page([listRow(1, { targets })]) });
    expect(host.querySelectorAll('[data-testid="unscheduled-mark"]')).toHaveLength(1);
  });
});

describe("the time and the attention badge of a row", () => {
  it("shows when it goes out in the person's zone, and when it was published otherwise", async () => {
    localStorage.setItem("shoutory.zone", "Africa/Cairo");
    const waiting = target(1, {
      operation_state: "pending",
      published_at: null,
      schedule_state: "scheduled",
      due_at: "2026-12-01T07:00:00.000Z",
      due_tz: "Africa/Cairo",
    });
    const { host } = await visit({
      postList: () => page([listRow(1, { status: "scheduled", targets: [waiting] }), listRow(2)]),
    });
    const [first, second] = all(host, "post-row");
    expect(first?.textContent).toMatch(/Goes out .*2026 at 9:00 AM/);
    expect(first?.textContent).not.toContain("GMT");
    expect(second?.textContent).toMatch(/Published .*2026/);
  });
});

describe("a row whose time had passed when the list was read", () => {
  it("says a time that had passed when the list was read was due, and the target waits its turn", async () => {
    const late = target(1, {
      operation_state: "pending",
      published_at: null,
      schedule_state: "scheduled",
      due_at: "2026-11-30T06:00:00.000Z",
      due_tz: "Africa/Cairo",
    });
    const { host } = await visit({ postList: () => page([listRow(1, { targets: [late] })]) });
    const row = byId(host, "post-row")?.textContent;
    expect(row).toMatch(/Was due .*2026 at 8:00 AM/);
    expect(row).toContain("Waiting its turn");
    expect(row).not.toContain("Goes out");
  });
});

describe("which rows name a time to come, and which need the person", () => {
  // [the target, whether the row says "Goes out"]: only a target that waits for its time goes out by itself.
  it.each<[string, Record<string, unknown>, boolean]>([
    ["waiting to be sent", { operation_state: "pending", schedule_state: "scheduled" }, true],
    ["scheduled with no operation yet", { operation_state: null, schedule_state: "scheduled" }, true],
    ["cancelled", { operation_state: "cancelled", schedule_state: "settled" }, false],
    ["missed", { operation_state: "missed", schedule_state: "settled" }, false],
    ["needing a check", { operation_state: "needs_human", schedule_state: "held" }, false],
    ["replaced", { operation_state: "superseded_after_unknown_outcome", schedule_state: "settled" }, false],
    ["being sent", { operation_state: "dispatching", schedule_state: "in_progress" }, false],
  ])("a target %s: the row says Goes out: %s", async (_name, change, goesOut) => {
    const waiting = target(1, {
      published_at: null,
      due_at: "2026-12-01T07:00:00.000Z",
      due_tz: "Africa/Cairo",
      ...change,
    });
    const { host } = await visit({ postList: () => page([listRow(1, { targets: [waiting] })]) });
    expect(byId(host, "post-row")?.textContent?.includes("Goes out")).toBe(goesOut);
  });

  it.each<[string, Record<string, unknown>[], boolean]>([
    ["a target needing a check", [{ operation_state: "needs_human", published_at: null }], true],
    ["a target that could not be confirmed", [{ operation_state: "unverified", published_at: null }], true],
    ["a missed target", [{ operation_state: "missed", published_at: null }], true],
    ["a held target", [{ operation_state: "blocked_reconnect", published_at: null }], true],
    ["a target held for its media", [{ operation_state: "pending", hold_reason: "held_media" }], true],
    ["a published target", [{}], false],
    ["a waiting target", [{ operation_state: "pending", published_at: null }], false],
  ])("the attention badge for %s is %s", async (_name, changes, shown) => {
    const targets = changes.map((change, n) => target(n + 1, change));
    const { host } = await visit({ postList: () => page([listRow(1, { targets })]) });
    expect(byId(host, "post-attention") !== null).toBe(shown);
  });
});

describe("the filters", () => {
  it("asks the server for the chosen status", async () => {
    const { host, stub } = await visit({ postList: () => page([listRow(1)]) });
    pick(host, "Show", "Missed");
    await settle();
    expect(listCalls(stub).at(-1)?.searchParams.get("status")).toBe("missed");
    expect(host.querySelector('[data-testid="posts-filter"]')?.textContent).toContain("Missed");
  });

  it("Needs attention reads the newest posts in pages and lists only the rows that need a person", async () => {
    const needs = [{ operation_state: "needs_human", published_at: null }];
    const missed = target(1, { operation_state: "missed", published_at: null });
    const { host, stub } = await visit({
      postList: (query) =>
        query.get("cursor") === "cursor-1"
          ? page([listRow(3, { targets: [missed] })])
          : page([listRow(1), listRow(2, { targets: [target(1, needs[0])] })], "cursor-1"),
    });
    pick(host, "Show", "Needs attention");
    await settle();
    expect(all(host, "post-row").map((one) => one.dataset.postId)).toEqual([postId(2), postId(3)]);
    const calls = listCalls(stub).slice(1);
    expect(calls.map((url) => url.searchParams.get("limit"))).toEqual(["100", "100"]);
    expect(calls[1]?.searchParams.get("cursor")).toBe("cursor-1");
    expect(calls.every((url) => url.searchParams.get("status") === null)).toBe(true);
    expect(byId(host, "posts-checked-note")).toBeNull();
  });

  it("Needs attention says how many posts it checked when the posts did not end within its bound", async () => {
    let made = 0;
    const { host, stub } = await visit({
      postList: () => {
        made += 1;
        return page([listRow(made)], `cursor-${made}`);
      },
    });
    pick(host, "Show", "Needs attention");
    await settle();
    expect(listCalls(stub)).toHaveLength(6);
    expect(byId(host, "posts-checked-note")?.textContent).toMatch(/newest 5 posts/);
  });

  it("an empty Needs attention says nothing needs you, positively", async () => {
    const { host } = await visit({ postList: () => page([listRow(1)]) });
    pick(host, "Show", "Needs attention");
    await settle();
    expect(state(host)).toBe("cleared");
    expect(host.querySelector('[data-kind="cleared"] h2')?.textContent).toBe("Nothing needs you");
  });
});

describe("the empty kinds", () => {
  it("first use says no posts yet and offers New post, which opens the composer", async () => {
    const { host, router } = await visit();
    expect(state(host)).toBe("empty");
    expect(host.querySelector('[data-kind="first-use"] h2')?.textContent).toBe("No posts yet");
    click(byId(host, "posts-empty-new") as HTMLElement);
    await settle();
    expect(router.state.location.pathname).toBe(`${PATH}/new`);
  });

  it("a status with no posts is filtered-out, and Clear filters shows every post again", async () => {
    const { host } = await visit({
      postList: (query) => page(query.get("status") === null ? [listRow(1)] : []),
    });
    pick(host, "Show", "Failed");
    await settle();
    expect(state(host)).toBe("filtered");
    expect(host.querySelector('[data-kind="filtered-out"] h2')?.textContent).toBe(
      "No posts match these filters",
    );
    click(
      [...host.querySelectorAll<HTMLElement>('[data-kind="filtered-out"] button')].find((one) =>
        one.textContent?.includes("Clear filters"),
      ) as HTMLElement,
    );
    await settle();
    expect(all(host, "post-row")).toHaveLength(1);
  });
});

describe("reading the list", () => {
  it("Show more appends the next page once and drops a post both pages hold", async () => {
    let read = 0;
    const { host, stub } = await visit({
      postList: () =>
        read++ === 0 ? page([listRow(1), listRow(2)], "cursor-1") : page([listRow(2), listRow(3)]),
    });
    click(byId(host, "posts-more") as HTMLElement);
    click(byId(host, "posts-more") ?? document.body);
    await settle();
    expect(all(host, "post-row")).toHaveLength(3);
    expect(byId(host, "posts-more")).toBeNull();
    expect(listCalls(stub)).toHaveLength(2);
    expect(listCalls(stub)[1]?.searchParams.get("cursor")).toBe("cursor-1");
  });
});

describe("the keyboard's place after the last page", () => {
  it("stays in the list when Show more goes away", async () => {
    let read = 0;
    const { host } = await visit({
      postList: () => (read++ === 0 ? page([listRow(1)], "cursor-1") : page([listRow(2)])),
    });
    (byId(host, "posts-more") as HTMLElement).focus();
    click(byId(host, "posts-more") as HTMLElement);
    await settle();
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement?.querySelectorAll('[data-testid="post-row"]')).toHaveLength(2);
  });
});

describe("an answer that comes too late", () => {
  it("drops the answer of Show more that arrives after the filter changed", async () => {
    let release: (answer: Response) => void = () => undefined;
    const { host } = await visit({
      postList: (query) => {
        if (query.get("cursor") === "cursor-1") return new Promise<Response>((done) => (release = done));
        return query.get("status") === "missed" ? page([listRow(7)]) : page([listRow(1)], "cursor-1");
      },
    });
    click(byId(host, "posts-more") as HTMLElement);
    await settle();
    pick(host, "Show", "Missed");
    await settle();
    expect(all(host, "post-row").map((one) => one.dataset.postId)).toEqual([postId(7)]);
    release(page([listRow(2), listRow(3)]));
    await settle();
    expect(all(host, "post-row").map((one) => one.dataset.postId)).toEqual([postId(7)]);
  });
});

describe("a read that fails", () => {
  it("a failed Show more keeps the rows and says so", async () => {
    let read = 0;
    const { host } = await visit({
      postList: () => (read++ === 0 ? page([listRow(1)], "cursor-1") : refusal("internal_error", 500)),
    });
    click(byId(host, "posts-more") as HTMLElement);
    await settle();
    expect(all(host, "post-row")).toHaveLength(1);
    expect(byId(host, "posts-more-error")?.textContent).toMatch(/could not load more/i);
  });

  it("a failed read shows the panel with its request id and reads again on Try again", async () => {
    let failing = true;
    const { host } = await visit({
      postList: () => (failing ? refusal("internal_error", 500) : page([listRow(1)])),
    });
    expect(state(host)).toBe("failed");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("We could not load your posts");
    expect(host.textContent).toContain("req-42");
    expect(host.textContent).not.toContain("words the user must never see");
    failing = false;
    click(byId(host, "posts-retry") as HTMLElement);
    await settle();
    expect(all(host, "post-row")).toHaveLength(1);
  });
});

describe("what the list does not know or may not show", () => {
  it("a role that cannot see posts gets the page for a refused screen", async () => {
    const { host } = await visit({ postList: () => refusal("forbidden", 403) });
    expect(host.querySelector("h1")?.textContent).toMatch(/do not have access/i);
  });

  it("names a channel the list does not know by a plain word, never its id", async () => {
    const stranger = target(1, { channel_id: "0190a000-0000-7000-8000-0000000000dd" });
    const { host } = await visit({ postList: () => page([listRow(1, { targets: [stranger] })]) });
    expect(all(host, "post-target")[0]?.textContent).toContain("a channel");
    expect(host.textContent).not.toContain("0190a000-0000-7000-8000-0000000000dd");
  });

  it("two channels of one post are two target lines in order", async () => {
    const targets = [
      target(1),
      target(2, { channel_id: CHANNEL_TWO, operation_state: "failed", published_at: null }),
    ];
    const { host } = await visit({ postList: () => page([listRow(1, { targets })]) });
    const lines = all(host, "post-target").map((one) => one.textContent ?? "");
    expect(lines[0]).toContain("Acme Page");
    expect(lines[1]).toContain("Acme Shop");
    expect(CHANNEL_ONE).not.toBe(CHANNEL_TWO);
  });
});

describe("the navigation", () => {
  it("offers Posts and New post in the rail to a role that can edit", async () => {
    const { host } = await visit();
    expect(host.querySelector(`nav a[href="${PATH}"]`)?.textContent).toBe("Posts");
    expect(host.querySelector(`nav a[href="${PATH}/new"]`)?.textContent).toBe("New post");
  });

  it("offers Campaigns in the rail, which holds Labels, and the board as a tab", async () => {
    const { host } = await visit();
    expect(host.querySelector(`nav a[href="/w/${POST_WS}/campaigns"]`)).not.toBeNull();
    expect(host.querySelector(`nav a[href="/w/${POST_WS}/board"]`)?.textContent).toBe("Board");
    expect(host.querySelector(`nav a[href="/w/${POST_WS}/labels"]`)).toBeNull();
  });
});

describe("labels and campaigns on the list", () => {
  const RED = { id: "label-red", name: "Promo", colour: "red", version: 1, post_count: 1 };
  const CAMPAIGN = {
    id: "campaign-1",
    name: "Launch",
    colour: "teal",
    version: 1,
    post_count: 1,
    archived_at: null,
  };
  const groupings = (kind: string) => json({ data: kind === "labels" ? [RED] : [CAMPAIGN] });

  it("shows each row's labels as chips with their colour dot", async () => {
    const { host } = await visit({
      groupings,
      postList: () => page([listRow(1, { labels: [{ id: "label-red", name: "Promo", colour: "red" }] })]),
    });
    const chips = all(host, "post-labels");
    expect(chips).toHaveLength(1);
    expect(chips[0]?.querySelector('[data-colour="red"]')).not.toBeNull();
  });

  it("asks the server for the chosen label and campaign and reads them back from the address", async () => {
    const { host, stub } = await visit({ groupings, postList: () => page([listRow(1)]) });
    click(byId(host, "posts-filter-label") as HTMLElement);
    click(byId(document.body, "posts-filter-label-label-red") as HTMLElement);
    await settle();
    expect(listCalls(stub).at(-1)?.searchParams.get("labels")).toBe("label-red");
    click(byId(host, "posts-filter-campaign") as HTMLElement);
    click(byId(document.body, "posts-filter-campaign-campaign-1") as HTMLElement);
    await settle();
    const last = listCalls(stub).at(-1);
    expect([last?.searchParams.get("labels"), last?.searchParams.get("campaigns")]).toEqual([
      "label-red",
      "campaign-1",
    ]);
  });
});

describe("the names the list can be narrowed by", () => {
  const RED = { id: "label-red", name: "Promo", colour: "red", version: 1, post_count: 1 };
  const groupings = (kind: string) => json({ data: kind === "labels" ? [RED] : [] });

  it("offers the labels with each name isolated in its own direction run", async () => {
    const { host } = await visit({ groupings, postList: () => page([listRow(1)]) });
    click(byId(host, "posts-filter-label") as HTMLElement);
    expect(byId(document.body, "posts-filter-label-label-red")?.textContent).toBe("⁨Promo⁩");
  });

  it("an address that names a label starts narrowed, and an empty answer is the filtered-out state", async () => {
    const { host, stub } = await visit(
      { groupings, postList: () => page([]) },
      "en",
      `${PATH}?label=label-red`,
    );
    expect(listCalls(stub)[0]?.searchParams.get("labels")).toBe("label-red");
    expect(state(host)).toBe("filtered");
  });

  it("keeps the list working and says so when the labels cannot be read", async () => {
    const { host } = await visit({
      groupings: () => refusal("service_unavailable", 503),
      postList: () => page([listRow(1)]),
    });
    expect(all(host, "post-row")).toHaveLength(1);
    expect(byId(host, "posts-filter-failed")).not.toBeNull();
    expect(byId(host, "posts-filter-label")).toBeNull();
  });
});
