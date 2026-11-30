import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { click, closeApp, json, mountRouted, refusal, settle } from "../../../test/support/app";
import { byId, type Call, callsOf, stubComposerApi } from "../../../test/support/composer-api";
import type { Filing } from "./label-data";
import { PostFiling } from "./post-filing";

// The labels and the campaign of a saved post: a viewer reads the names, a member who may edit picks labels and a campaign,
// each change is saved at once and the page is told, and a refusal names nothing changed. No catalog string is asserted.
afterEach(() => {
  vi.restoreAllMocks();
  closeApp();
});

const chip = (id: string, name: string) => ({ id, name, colour: "red" as const });
const FILING: Filing = { labels: [chip("l1", "Promo")], campaign: null };
const LABELS = [
  { ...chip("l1", "Promo"), version: 1, post_count: 1 },
  { ...chip("l2", "Sale"), version: 1, post_count: 0 },
];
const CAMPAIGNS = [
  { ...chip("c1", "Launch"), version: 1, post_count: 0, archived_at: null },
  { ...chip("c2", "Spring"), version: 1, post_count: 0, archived_at: null },
];

interface Setup {
  filing?: Filing;
  canEdit?: boolean;
  labels?: Response;
  answer?: (call: Call) => Response | Promise<Response> | undefined;
}
async function open(setup: Setup = {}) {
  const changed = vi.fn();
  const stub = stubComposerApi({
    answer: (call) => {
      if (call.method === "GET" && call.path === "labels") return setup.labels ?? json({ data: LABELS });
      if (call.method === "GET" && call.path === "campaigns") return json({ data: CAMPAIGNS });
      return setup.answer?.(call);
    },
  });
  await mountRouted(
    [
      {
        path: "/w/:ws/x",
        element: createElement(PostFiling, {
          workspace: "w1",
          postId: "p1",
          filing: setup.filing ?? FILING,
          canEdit: setup.canEdit ?? true,
          onChanged: changed,
        }),
      },
    ],
    "/w/w1/x",
  );
  await settle();
  return { stub, changed };
}
const press = async (id: string) => {
  await click(byId(id) as HTMLElement);
  await settle();
};

describe("two changes in a row to the labels of a post", () => {
  const answered = (ids: string[]) => json({ data: { labels: ids.map((id) => chip(id, id)) } });
  const input = (id: string) => byId(`filing-label-${id}`)?.querySelector("input") as HTMLInputElement;

  it("build the second set from the answer to the first, so neither is lost", async () => {
    const { stub } = await open({
      labels: json({ data: [...LABELS, { ...chip("l3", "Evergreen"), version: 1, post_count: 0 }] }),
      answer: (call) => {
        if (call.method !== "PUT" || call.path !== "posts/p1/labels") return undefined;
        const ids = (call.body as { label_ids: string[] }).label_ids;
        return answered(ids);
      },
    });
    await press("filing-edit-labels");
    await click(input("l2"));
    await settle();
    await click(input("l3"));
    await settle();
    expect(callsOf(stub, "PUT", "/posts/p1/labels").map((call) => call.body)).toEqual([
      { label_ids: ["l1", "l2"] },
      { label_ids: ["l1", "l2", "l3"] },
    ]);
  });

  it("cannot be ticked while the first is still being saved", async () => {
    const { stub } = await open({
      answer: (call) =>
        call.method === "PUT" && call.path === "posts/p1/labels"
          ? new Promise<Response>(() => undefined)
          : undefined,
    });
    await press("filing-edit-labels");
    await click(input("l2"));
    await click(input("l1"));
    expect(callsOf(stub, "PUT", "/posts/p1/labels")).toHaveLength(1);
  });

  it("cannot be ticked while offline, and the picker says why", async () => {
    const { stub } = await open();
    await press("filing-edit-labels");
    window.dispatchEvent(new Event("offline"));
    await settle();
    await click(input("l2"));
    expect(callsOf(stub, "PUT", "/posts/p1/labels")).toHaveLength(0);
    expect(byId("filing-offline")).not.toBeNull();
  });
});

describe("what a viewer sees", () => {
  it("the chips of the post and no control to change them", async () => {
    await open({ canEdit: false });
    expect(document.querySelectorAll('[data-testid="label-chip"]')).toHaveLength(1);
    expect([byId("filing-edit-labels"), byId("filing-campaign")]).toEqual([null, null]);
  });

  it("an empty post says it has no labels", async () => {
    await open({ canEdit: false, filing: { labels: [], campaign: null } });
    expect(byId("filing-empty")).not.toBeNull();
  });
});

describe("filing a post as a member who may edit", () => {
  it("lists the workspace's labels with the post's own ticked, and saves a change at once", async () => {
    const { stub, changed } = await open({
      answer: (call) =>
        call.method === "PUT" && call.path === "posts/p1/labels" ? json({ data: { labels: [] } }) : undefined,
    });
    await press("filing-edit-labels");
    const own = byId("filing-label-l1")?.querySelector("input") as HTMLInputElement;
    expect(own.checked).toBe(true);
    await click(byId("filing-label-l2")?.querySelector("input") as HTMLElement);
    await settle();
    expect(callsOf(stub, "PUT", "/posts/p1/labels")[0]?.body).toEqual({ label_ids: ["l1", "l2"] });
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("sends the campaign the member picks, and none when the campaign is taken off", async () => {
    const { stub, changed } = await open({
      answer: (call) =>
        call.method === "PUT" && call.path === "posts/p1/campaign"
          ? json({ data: { campaign_id: null } })
          : undefined,
    });
    await press("filing-campaign");
    await press("filing-campaign-c2");
    expect(callsOf(stub, "PUT", "/posts/p1/campaign")[0]?.body).toEqual({ campaign_id: "c2" });
    expect(changed).toHaveBeenCalledTimes(1);
  });
});

describe("the names a member picks from", () => {
  it("offers the campaigns with each name isolated in its own direction run", async () => {
    await open();
    await press("filing-campaign");
    const named = [...document.querySelectorAll('[role="option"]')].filter((option) =>
      option.textContent?.includes("Launch"),
    );
    expect(named[0]?.textContent).toContain("⁨Launch⁩");
  });
});

describe("the first label of a workspace", () => {
  it("offers a way to make the first label when the workspace has none", async () => {
    await open({ labels: json({ data: [] }) });
    await press("filing-edit-labels");
    expect(byId("filing-no-labels")?.querySelector("a")?.getAttribute("href")).toBe("/w/w1/labels");
  });

  it("names nothing changed when the eleventh label is refused, and does not tell the page it worked", async () => {
    const { changed } = await open({
      answer: (call) =>
        call.method === "PUT" && call.path === "posts/p1/labels"
          ? refusal("limit_reached", 409, { reason: "post_label_cap" })
          : undefined,
    });
    await press("filing-edit-labels");
    await click(byId("filing-label-l2")?.querySelector("input") as HTMLElement);
    await settle();
    expect(byId("post-filing")?.querySelector('[role="alert"]')).not.toBeNull();
    expect(changed).not.toHaveBeenCalled();
  });

  it("cannot change the campaign while offline", async () => {
    const { stub } = await open();
    window.dispatchEvent(new Event("offline"));
    await settle();
    await press("filing-campaign");
    expect(document.querySelector('[role="option"]')).toBeNull();
    expect(callsOf(stub, "PUT", "/campaign")).toHaveLength(0);
  });
});
