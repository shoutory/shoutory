import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import {
  byText,
  callsTo,
  click,
  closeApp,
  json,
  openApp,
  pageOf,
  refusal,
  settle,
  stubApi,
  WORKSPACES,
} from "../../test/support/app";

afterEach(closeApp);

const POST = "0190a000-0000-7000-8000-000000000a01";
const item = (change: Record<string, unknown> = {}) => ({
  event: "post.needs_a_person",
  reason: "post_needs_a_person",
  message: {
    en: "A post failed or needs a person to decide what happens next.",
    ar: "فشل منشور أو يحتاج إلى شخص يقرر ما يلزم.",
  },
  next_step: { en: "Open the post and choose what to do.", ar: "افتح المنشور واختر ما تريد فعله." },
  fix: "posts",
  subject: { kind: "post", id: POST, name: "Launch day" },
  at: null,
  zone: null,
  ...change,
});
const channelItem = item({
  event: "channel.needs_reconnect",
  reason: "channel_needs_reconnect",
  message: { en: "A channel lost its connection and posts to it are on hold.", ar: "فقدت قناة ربطها." },
  next_step: { en: "Reconnect the channel.", ar: "أعد ربط القناة." },
  fix: "channels",
  subject: { kind: "channel", id: "c1", name: "Studio page" },
});
const list = (items: unknown[]) => () => json({ data: { items } });
const card = (host: ParentNode) => host.querySelector<HTMLElement>('[data-testid="attention-list"]');

describe("the attention card on the workspace home", () => {
  it("lists each item with its message, next step and subject, and links to the page that fixes it", async () => {
    stubApi({ attention: list([item(), channelItem]) });
    const { host } = await openApp("/w/w1");
    const links = [...(card(host)?.querySelectorAll<HTMLAnchorElement>("a") ?? [])].map((link) =>
      link.getAttribute("href"),
    );
    expect(card(host)?.textContent).toContain("A post failed or needs a person");
    expect(card(host)?.textContent).toContain("Open the post and choose what to do.");
    expect(card(host)?.textContent).toContain("Launch day");
    expect(links).toEqual([`/w/w1/posts/${POST}`, "/w/w1/channels"]);
  });

  it("reads the message in Arabic from the catalogue when the page is Arabic", async () => {
    stubApi({ attention: list([item()]) });
    const { host } = await openApp("/w/w1", "ar");
    expect(card(host)?.textContent).toContain("فشل منشور أو يحتاج إلى شخص يقرر ما يلزم.");
    expect(card(host)?.textContent).not.toContain("A post failed");
  });

  it("says nothing needs a person only after the server has answered an empty list", async () => {
    let answer: (response: Response) => void = () => undefined;
    stubApi({ attention: () => new Promise<Response>((resolve) => (answer = resolve)) });
    const { host } = await openApp("/w/w1");
    expect(host.textContent).not.toMatch(/nothing needs you/i);
    await act(async () => answer(json({ data: { items: [] } })));
    await settle();
    expect(card(host)?.textContent).toMatch(/nothing needs you/i);
  });

  it("shows an error with a way to try again, never the all-clear, and recovers on retry", async () => {
    let calls = 0;
    stubApi({
      attention: () =>
        ++calls === 1 ? refusal("service_unavailable", 503) : json({ data: { items: [item()] } }),
    });
    const { host } = await openApp("/w/w1");
    expect(card(host)?.textContent).not.toMatch(/nothing needs you/i);
    expect(card(host)?.querySelector('[role="alert"]')).not.toBeNull();
    click(byText(card(host) as HTMLElement, "button", "Retry"));
    await settle();
    expect(card(host)?.textContent).toContain("Launch day");
  });

  it("says when the list was cut at its 50 items", async () => {
    const many = Array.from({ length: 50 }, (_, at) =>
      item({ subject: { kind: "post", id: `p${at}`, name: `Post ${at}` } }),
    );
    stubApi({ attention: list(many) });
    const { host } = await openApp("/w/w1");
    expect(card(host)?.querySelectorAll("li")).toHaveLength(50);
    expect(card(host)?.textContent).toMatch(/first 50/i);
  });
});

describe("the date of an attention item", () => {
  const emptyDay = (at: string) =>
    item({
      event: "queue.day_empty",
      reason: "queue_day_empty",
      message: { en: "A queue has a day with no post.", ar: "لا منشور في يوم من قائمة." },
      next_step: { en: "Add a post to the queue.", ar: "أضف منشورا." },
      fix: "queues",
      subject: { kind: "queue", id: "q1", name: "Weekday queue" },
      at,
      zone: "Pacific/Auckland",
    });

  it("shows two empty days of one queue as two items, each day with the queue's time zone", async () => {
    stubApi({ attention: list([emptyDay("2026-03-11"), emptyDay("2026-03-12")]) });
    const { host } = await openApp("/w/w1");
    const rows = [...(card(host)?.querySelectorAll("li") ?? [])].map((row) => row.textContent);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain("March 11, 2026");
    expect(rows[1]).toContain("March 12, 2026");
    expect(rows.every((row) => row?.includes("Pacific/Auckland"))).toBe(true);
  });

  it("shows an instant with its time zone", async () => {
    stubApi({ attention: list([{ ...channelItem, at: "2026-03-10T09:00:00.000Z" }]) });
    const { host } = await openApp("/w/w1");
    expect(card(host)?.textContent).toMatch(/March 10, 2026.*9:00.*UTC/);
  });
});

describe("the attention card for a role", () => {
  it("is left out, and asks nothing, for a person who cannot view posts", async () => {
    const stub = stubApi({
      workspaces: pageOf(
        WORKSPACES.map((one) =>
          one.id === "w1" ? { ...one, role_name: "Custom", permissions: ["channels.view"] } : one,
        ),
      ),
    });
    const { host } = await openApp("/w/w1");
    expect(card(host)).toBeNull();
    expect(callsTo(stub, "GET", "/attention")).toHaveLength(0);
  });
});
