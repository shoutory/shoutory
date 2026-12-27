import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import {
  type Api,
  byText,
  CONNECT_WS,
  channelPage,
  click,
  closeApp,
  json,
  openApp,
  pageOf,
  refusal,
  settle,
  uuidWorkspaces,
} from "../../test/support/app";
import { stubHome } from "../../test/support/today";

afterEach(closeApp);

type List = "next" | "recent";
type Answer = () => Response | Promise<Response>;

const row = (change: Record<string, unknown> = {}) => ({
  post_id: "0190a000-0000-7000-8000-00000000a001",
  channel_id: "0190a000-0000-7000-8000-00000000d001",
  channel_name: "Studio page",
  state: "scheduled",
  excerpt: "Autumn launch",
  at: "2026-12-30T09:00:00.000Z",
  zone: "Asia/Tokyo",
  hold_reason: null,
  ...change,
});
const items =
  (...rows: unknown[]): Answer =>
  () =>
    json({ data: { items: rows } });

const NEXT = items(row());
const RECENT = items(
  row({ state: "published", excerpt: "Shipped note", post_id: "0190a000-0000-7000-8000-00000000a002" }),
  row({ state: "failed", excerpt: "Broken note", post_id: "0190a000-0000-7000-8000-00000000a003" }),
);

async function home(today: Partial<Record<List, Answer>> = {}, api: Api = {}, locale: "en" | "ar" = "en") {
  const asked: string[] = [];
  stubHome({ workspaces: uuidWorkspaces(), ...api }, (name) => {
    const list = name as List;
    asked.push(list);
    return (today[list] ?? (list === "next" ? NEXT : RECENT))();
  });
  const { host } = await openApp(`/w/${CONNECT_WS}`, locale);
  await settle();
  return { host, asked };
}

const card = (host: ParentNode, id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const rows = (host: ParentNode, id: string) => [
  ...(card(host, id)?.querySelectorAll<HTMLElement>('[data-testid="today-row"]') ?? []),
];
const links = (within: Element | null) =>
  [...(within?.querySelectorAll("a") ?? [])].map((one) => one.getAttribute("href"));

describe("the posts cards on the workspace home", () => {
  it("shows the next and the last posts with channel, text, time zone and a link to the post", async () => {
    const { host } = await home();
    const next = rows(host, "today-next");
    expect(next).toHaveLength(1);
    expect(next[0]?.textContent).toContain("Studio page");
    expect(next[0]?.textContent).toContain("Autumn launch");
    expect(next[0]?.textContent).toContain("GMT+9");
    expect(links(next[0] ?? null)).toContain(`/w/${CONNECT_WS}/posts/0190a000-0000-7000-8000-00000000a001`);
    expect(rows(host, "today-recent").map((one) => one.dataset.state)).toEqual(["published", "failed"]);
  });

  it("says on a row that a newer change is not scheduled yet", async () => {
    const { host } = await home({ next: items(row({ unscheduled_change: true })) });
    expect(rows(host, "today-next")[0]?.textContent).toContain("A newer change is not scheduled yet");
  });

  it("says when a failed post was planned for, never when it failed", async () => {
    const { host } = await home();
    const [published, failed] = rows(host, "today-recent");
    expect(failed?.textContent).toMatch(/planned for/i);
    expect(failed?.textContent).not.toMatch(/failed at/i);
    expect(published?.textContent).not.toMatch(/planned for/i);
  });

  it.each([
    ["held_queue_paused", /queue paused/i],
    ["held_media", /waiting for its media/i],
    ["held_client", /client put this post on hold/i],
    ["held_restore", /held after a restore\. check studio page first\./i],
  ])("says why a post held as %s will not go out", async (hold_reason, words) => {
    const { host } = await home({ next: items(row({ hold_reason })) });
    const text = rows(host, "today-next")[0]?.textContent;
    expect(text).toMatch(words);
    expect(text).not.toMatch(/goes out/i);
  });

  it("says its words in Arabic", async () => {
    const { host } = await home({}, {}, "ar");
    for (const id of ["today-next", "today-recent"])
      expect(card(host, id)?.querySelector("h2")?.textContent).toMatch(/[؀-ۿ]/);
  });
});

describe("what moves while the workspace home arrives", () => {
  it("asks for the cards beside the attention list and shows them once it has answered, so they never slide down", async () => {
    let answer: (response: Response) => void = () => undefined;
    const attention = () => new Promise<Response>((resolve) => (answer = resolve));
    const { host, asked } = await home({}, { attention });
    expect(asked).toEqual(expect.arrayContaining(["next", "recent"]));
    expect(card(host, "today-next")?.closest("[hidden]")).not.toBeNull();
    await act(async () => answer(json({ data: { items: [] } })));
    await settle();
    expect(card(host, "today-next")?.closest("[hidden]")).toBeNull();
  });

  it("draws no frame at the start address before it moves on to the workspace", async () => {
    stubHome({ workspaces: uuidWorkspaces() });
    // With one workspace the workspace switcher shows only while no workspace is open, which is that first frame.
    // It is gone again on the workspace's own page, so having drawn it shows as taking it away.
    const taken: Node[] = [];
    const observer = new MutationObserver((changes) => {
      for (const change of changes) taken.push(...change.removedNodes);
    });
    observer.observe(document.body, { childList: true, subtree: true });
    const { router } = await openApp("/");
    await settle();
    observer.disconnect();
    expect(router.state.location.pathname).toBe(`/w/${CONNECT_WS}`);
    const switchers = taken.filter(
      (node) => node instanceof Element && node.querySelector('[data-testid="switcher-workspace"]'),
    );
    expect(switchers).toEqual([]);
  });
});

describe("each posts card on its own", () => {
  it("keeps the other cards when one card's read fails, with no empty words and a retry", async () => {
    let failing = true;
    const { host } = await home({
      recent: () => (failing ? refusal("internal_error", 500) : RECENT()),
    });
    const failed = card(host, "today-recent");
    expect(failed?.querySelector('[role="alert"]')).not.toBeNull();
    expect(failed?.querySelector('[data-kind="first-use"]') ?? null).toBeNull();
    expect(rows(host, "today-next")).toHaveLength(1);
    expect(card(host, "attention-list")).not.toBeNull();
    failing = false;
    click(byText(failed as HTMLElement, "button", "Retry"));
    await settle();
    expect(rows(host, "today-recent")).toHaveLength(2);
  });

  it.each([
    ["a new workspace", null, true, `/w/${CONNECT_WS}/posts/new`],
    ["an archived workspace", "2026-12-01T00:00:00.000Z", false, `/w/${CONNECT_WS}/calendar`],
  ])(
    "gives %s one action per empty card, only actions it can take",
    async (_name, archived_at, steps, to) => {
      const workspaces = pageOf([
        {
          id: CONNECT_WS,
          organization_id: "o1",
          name: "Acme Connect",
          slug: "acme-connect",
          role: "owner",
          archived_at,
          avatar: null,
          organization_type: "agency",
        },
      ]);
      const { host } = await home(
        { next: items(), recent: items() },
        { workspaces, channelList: () => channelPage([]) },
      );
      expect(host.querySelector('[data-step="channel"]') !== null).toBe(steps);
      expect(links(card(host, "today-next"))).toEqual([to]);
      expect(links(card(host, "today-recent"))).toEqual([`/w/${CONNECT_WS}/posts`]);
      expect(host.textContent).not.toMatch(/not available/i);
    },
  );
});
