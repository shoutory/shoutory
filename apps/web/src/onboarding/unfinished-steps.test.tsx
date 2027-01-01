import { afterEach, describe, expect, it } from "vitest";
import {
  byText,
  channelPage,
  click,
  closeApp,
  json,
  openApp,
  pageOf,
  settle,
  uuidWorkspaces,
} from "../../test/support/app";
import { POST_WS, stubPostApi } from "../../test/support/post-api";

afterEach(closeApp);

const HOME = `/w/${POST_WS}`;
const POSTS = () => json({ data: [{ id: "p1", status: "draft" }], meta: { next_cursor: null } });
const NO_CHANNELS = () => channelPage([]);

async function home(api: Parameters<typeof stubPostApi>[0], locale: "en" | "ar" = "en") {
  stubPostApi({ workspaces: uuidWorkspaces(), ...api });
  const opened = await openApp(HOME, locale);
  await settle();
  return opened.host;
}
const steps = (host: ParentNode) =>
  [...host.querySelectorAll<HTMLElement>('[data-testid="unfinished-step"]')].map((one) => ({
    key: one.dataset.step,
    href: one.querySelector("a")?.getAttribute("href"),
  }));

describe("the unfinished steps on the workspace home", () => {
  it.each([
    ["no channel and no post", NO_CHANNELS, undefined, ["channel", "post"]],
    ["a channel and no post", undefined, undefined, ["post"]],
    ["a channel and a post", undefined, POSTS, []],
    ["no channel but a post", NO_CHANNELS, POSTS, ["channel"]],
  ])(
    "lists the steps still to do for %s, derived from the server's answers",
    async (_name, channelList, postList, expected) => {
      const host = await home({ ...(channelList ? { channelList } : {}), ...(postList ? { postList } : {}) });
      expect(steps(host).map((one) => one.key)).toEqual(expected);
      expect(host.querySelector('[data-testid="unfinished-steps"]') === null).toBe(expected.length === 0);
    },
  );

  it("links each step to the screen that does it, in the workspace", async () => {
    const host = await home({ channelList: NO_CHANNELS });
    expect(steps(host)).toEqual([
      { key: "channel", href: `/w/${POST_WS}/channels` },
      { key: "post", href: `/w/${POST_WS}/posts/new` },
    ]);
  });

  it.each([
    ["viewer", []],
    ["approver", []],
    ["editor", ["post"]],
    ["admin", ["channel", "post"]],
    ["owner", ["channel", "post"]],
  ])("offers a %s only the steps of what that role may read and do", async (role, expected) => {
    const workspaces = pageOf([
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
    const host = await home({ workspaces, channelList: NO_CHANNELS });
    expect(steps(host).map((one) => one.key)).toEqual(expected);
  });
});

describe("where the unfinished steps stand", () => {
  const card = (host: ParentNode) => host.querySelector('[data-testid="unfinished-steps"]') as HTMLElement;
  const attention = (host: ParentNode) => host.querySelector('[data-testid="attention-list"]') as HTMLElement;
  const before = (first: Node, second: Node) =>
    (first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

  const next = (host: ParentNode) => host.querySelector('[data-testid="today-next"]') as HTMLElement;

  // Under the attention list, which is on screen before anything else is read and must not be pushed down.
  it("leads the day's cards with connecting a channel, as its one primary act, while there is none", async () => {
    const host = await home({ channelList: NO_CHANNELS });
    expect(before(attention(host), card(host))).toBe(true);
    expect(before(card(host), next(host))).toBe(true);
    const primary = [...card(host).querySelectorAll("a.bg-primary")].map((one) => one.textContent);
    expect(primary).toEqual(["Connect your first channel"]);
  });

  it("stands after the cards, with no primary act, once a channel is connected", async () => {
    const host = await home({});
    expect(before(next(host), card(host))).toBe(true);
    expect(card(host).querySelector("a.bg-primary")).toBeNull();
  });
});

const ALL = ["channels.view", "channels.manage", "posts.view", "posts.edit"];
const NONE = { channels: 0, posts: 0 };

describe("the unfinished steps of a custom role or an archived workspace", () => {
  it.each([
    ["a role with no channels.view", ["posts.view", "posts.edit"], null, ["post"], { channels: 0, posts: 1 }],
    [
      "a role that may view channels but not connect one",
      ["channels.view", "posts.view", "posts.edit"],
      null,
      ["post"],
      { channels: 0, posts: 1 },
    ],
    [
      "a role with no posts.edit",
      ["channels.view", "channels.manage", "posts.view"],
      null,
      ["channel"],
      { channels: 1, posts: 0 },
    ],
    ["a role with posts.view alone", ["posts.view"], null, [], NONE],
    ["an archived workspace", ALL, "2026-12-01T00:00:00.000Z", [], NONE],
  ])("reads and shows only what %s may act on", async (_name, permissions, archived_at, expected, reads) => {
    const workspaces = pageOf([
      {
        id: POST_WS,
        organization_id: "o1",
        name: "Acme Connect",
        slug: "acme-connect",
        role: "custom",
        role_name: "Custom",
        permissions,
        archived_at,
        avatar: null,
        organization_type: "agency",
      },
    ]);
    const asked = { channels: 0, posts: 0 };
    // The server refuses the list a role may not read.
    const answer = (list: "channels" | "posts", needed: string, then: () => Response) => () => {
      asked[list] += 1;
      return permissions.includes(needed) ? then() : new Response(null, { status: 403 });
    };
    const host = await home({
      workspaces,
      channelList: answer("channels", "channels.view", NO_CHANNELS),
      postList: answer("posts", "posts.view", () => json({ data: [], meta: { next_cursor: null } })),
    });
    const card = host.querySelector('[data-testid="unfinished-steps"]');
    expect(steps(host).map((one) => one.key)).toEqual(expected);
    expect(card === null).toBe(expected.length === 0);
    expect(card?.querySelector('[role="alert"]') ?? null).toBeNull();
    expect(asked).toEqual(reads);
  });
});

describe("the unfinished steps card itself", () => {
  it("shows the failure with a retry and no step it did not read", async () => {
    let failing = true;
    const host = await home({
      channelList: () => (failing ? new Response(null, { status: 500 }) : NO_CHANNELS()),
    });
    const card = () => host.querySelector<HTMLElement>('[data-testid="unfinished-steps"]');
    expect(card()?.querySelector("h2")).not.toBeNull();
    expect(card()?.querySelector('[role="alert"]')).not.toBeNull();
    expect(steps(host)).toEqual([]);
    failing = false;
    click(byText(card() as HTMLElement, "button", "Retry"));
    await settle();
    expect(steps(host).map((one) => one.key)).toEqual(["channel", "post"]);
  });

  it("says its steps in Arabic", async () => {
    const host = await home({ channelList: NO_CHANNELS }, "ar");
    expect(host.querySelector('[data-testid="unfinished-steps"]')?.textContent).toContain("اربط");
  });
});
