import { afterEach, describe, expect, it } from "vitest";
import { channelPage, closeApp, json, openApp, pageOf, settle, uuidWorkspaces } from "../../test/support/app";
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
    ["viewer", ["channel"]],
    ["approver", ["channel"]],
    ["editor", ["channel", "post"]],
    ["owner", ["channel", "post"]],
  ])("offers the post step to a %s only if that role may edit posts", async (role, expected) => {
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

  it("shows no card when the answers fail, never a guess", async () => {
    const host = await home({ channelList: () => new Response(null, { status: 500 }) });
    expect(host.querySelector('[data-testid="unfinished-steps"]')).toBeNull();
  });

  it("says its steps in Arabic", async () => {
    const host = await home({ channelList: NO_CHANNELS }, "ar");
    expect(host.querySelector('[data-testid="unfinished-steps"]')?.textContent).toContain("اربط");
  });
});
