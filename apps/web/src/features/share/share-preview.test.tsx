import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import {
  byText,
  callsTo,
  click,
  closeApp,
  json,
  openApp,
  refusal,
  settle,
  stubApi,
} from "../../../test/support/app";
import { byId, field, typeInto } from "../../../test/support/composer-api";

afterEach(closeApp);

const TOKEN = `${"b".repeat(42)}B`;
const LINK = `/share/preview#token=${TOKEN}`;
const text = (value: string) => [{ kind: "text", text: value }];
const variant = (over: Record<string, unknown> = {}) => ({
  ref: 0,
  channel_name: "Company page",
  locale: "en",
  post_type: "post",
  text: text("Hello from the preview"),
  parts: [],
  media: [],
  published_at: null,
  schedule: { local_due: "2026-12-10T10:00:00", due_tz: "Europe/Berlin", due_at: "2026-12-10T09:00:00.000Z" },
  ...over,
});
const preview = (over: Record<string, unknown> = {}) =>
  json({
    data: { variants: [variant()], can_comment: true, expires_at: "2026-12-30T10:00:00.000Z", ...over },
  });

describe("the shared preview page", () => {
  it("offers one open button, then shows the post with its channel, text and zone", async () => {
    const stub = stubApi({ sharePreview: () => preview() });
    const { host, router } = await openApp(LINK);
    expect(router.state.location.hash).toBe("");
    expect(callsTo(stub, "GET", "/api/share/preview")).toHaveLength(0);
    click(byText(host, "button", "Open the post"));
    await settle();
    expect(JSON.parse(String(callsTo(stub, "POST", "/api/share/open")[0]?.[1]?.body))).toMatchObject({
      token: TOKEN,
      kind: "preview",
    });
    expect(host.textContent).toContain("Company page");
    expect(host.textContent).toContain("Hello from the preview");
    expect(host.textContent).toContain("Planned for December 10, 2026");
    expect(host.textContent).toContain("GMT+1");
  });

  it("says when a published post was published, never that it is planned", async () => {
    const out = variant({ published_at: "2026-12-11T12:00:00.000Z" });
    stubApi({ sharePreview: () => preview({ variants: [out] }) });
    const { host } = await openApp("/share/preview");
    await settle();
    expect(host.textContent).toContain("Published on December 11, 2026");
    expect(host.textContent).not.toContain("Planned for");
  });

  it("writes the time of a post published at once in the reader's zone", async () => {
    localStorage.setItem("shoutory.zone", "Asia/Tokyo");
    const out = variant({ published_at: "2026-12-11T12:00:00.000Z", schedule: null });
    stubApi({ sharePreview: () => preview({ variants: [out] }) });
    const { host } = await openApp("/share/preview");
    await settle();
    expect(host.textContent).toContain("December 11, 2026 at 9:00 PM");
    localStorage.removeItem("shoutory.zone");
  });

  it.each(["en", "ar"] as const)("names the zone of the planned time once (%s)", async (locale) => {
    localStorage.setItem("shoutory.zone", "Asia/Tokyo");
    const utc = { local_due: "2026-12-10T09:00:00", due_tz: "UTC", due_at: "2026-12-10T09:00:00.000Z" };
    stubApi({ sharePreview: () => preview({ variants: [variant({ schedule: utc })] }) });
    const { host } = await openApp("/share/preview", locale);
    await settle();
    const planned = host.querySelector('[data-testid="share-variant"] time')?.parentElement?.textContent;
    expect(planned?.split("UTC")).toHaveLength(2);
  });

  it("writes the planned time in the language of the page", async () => {
    stubApi({ sharePreview: () => preview() });
    const { host } = await openApp("/share/preview", "ar");
    await settle();
    expect(host.textContent).toContain("ديسمبر");
    expect(host.textContent).not.toContain("2026-12-10");
  });
});

describe("the shared preview page: what goes with the text", () => {
  it("shows the content warning, the sensitive mark and the card of a link", async () => {
    const image = "0190a000-0000-7000-8000-0000000000e2";
    const card = {
      uri: "https://example.com/a",
      title: "Page title",
      description: "Words",
      image_media_id: image,
    };
    stubApi({
      sharePreview: () => preview({ variants: [variant({ warning: "Plot", sensitive: true, card })] }),
    });
    const { host } = await openApp("/share/preview");
    await settle();
    expect(byId("shown-warning")?.textContent).toContain("Plot");
    expect(byId("shown-sensitive")).not.toBeNull();
    expect(byId("link-card")?.querySelector("img")?.getAttribute("src")).toBe(
      `/api/share/media/${image}/thumb`,
    );
    expect(host.textContent).toContain("Page title");
  });
});

describe("the shared preview page: published settings", () => {
  it("shows each published setting with its name, and a link whole", async () => {
    const link = "https://example.test/a/very/long/path?campaign=autumn";
    const settings = [
      { key: "embed_link", value: link },
      { key: "headline", value: "Extra words" },
    ];
    stubApi({ sharePreview: () => preview({ variants: [variant({ settings })] }) });
    await openApp("/share/preview");
    await settle();
    const shown = byId("shown-settings") as HTMLElement;
    expect([...shown.querySelectorAll("dt")].map((one) => one.textContent)).toEqual([
      "Embed link",
      "Headline",
    ]);
    expect(shown.querySelector("a")?.getAttribute("href")).toBe(link);
    expect(shown.textContent).toContain("Extra words");
  });
});

describe("the shared preview page: a video", () => {
  it.each([
    [null, "Video", "This picture or video cannot be shown here."],
    ["a clip", "a clip", "a clip"],
  ])(
    "is shown as a video once it has no still picture, and in words once that fails too: alt %s",
    async (alt_text, name, words) => {
      const clip = "0190a000-0000-7000-8000-0000000000e4";
      const media = [{ media_id: clip, alt_text }];
      stubApi({ sharePreview: () => preview({ variants: [variant({ media })] }) });
      const { host } = await openApp("/share/preview");
      await settle();
      await act(() => {
        host.querySelector(`img[src="/api/share/media/${clip}/thumb"]`)?.dispatchEvent(new Event("error"));
      });
      const video = host.querySelector("video");
      expect([
        video?.getAttribute("src"),
        video?.hasAttribute("controls"),
        video?.hasAttribute("playsinline"),
        video?.getAttribute("aria-label"),
      ]).toEqual([`/api/share/media/${clip}/stripped#t=0.1`, true, true, name]);
      await act(() => {
        video?.dispatchEvent(new Event("error"));
      });
      expect(host.querySelector("video")).toBeNull();
      expect(host.querySelector('[data-testid="share-variant"]')?.textContent).toContain(words);
      // The words keep the box the picture had, at any width.
      const box = [...host.querySelectorAll("div")].find((one) => one.classList.contains("aspect-[4/3]"));
      expect([
        box?.textContent,
        box?.classList.contains("w-80"),
        box?.classList.contains("max-w-full"),
      ]).toEqual([words, true, true]);
    },
  );
});

describe("the shared preview page: media and links", () => {
  it.each([
    ["no alt text", null],
    ["an empty alt text", ""],
  ])("says No alt text in view for a medium with %s", async (_title, alt) => {
    const media = [{ media_id: "0190a000-0000-7000-8000-0000000000e1", alt_text: alt }];
    stubApi({ sharePreview: () => preview({ variants: [variant({ media })] }) });
    const { host } = await openApp(LINK);
    click(byText(host, "button", "Open the post"));
    await settle();
    expect(host.querySelector('[data-testid="share-variant"]')?.textContent).toContain("No alt text");
  });

  const COPY = "0190a000-0000-7000-8000-0000000000e3";
  it.each([
    ["ready", true, `/api/share/media/${COPY}/fit-9-9`],
    ["still being made", false, undefined],
  ])("says the channel gets a smaller copy that is %s", async (_title, ready, href) => {
    const media = [{ media_id: COPY, alt_text: null, copy: { profile: "fit-9-9", ready } }];
    stubApi({ sharePreview: () => preview({ variants: [variant({ media })] }) });
    await openApp("/share/preview");
    await settle();
    expect(byId("copy-note")?.textContent).toContain("smaller copy");
    expect(byId("copy-note")?.querySelector("a")?.getAttribute("href")).toBe(href);
  });

  it("says a link opens a new tab", async () => {
    const linked = [
      { kind: "text", text: "See " },
      { kind: "link", href: "https://example.test/page", text: "this page" },
    ];
    stubApi({ sharePreview: () => preview({ variants: [variant({ text: linked })] }) });
    const { host } = await openApp(LINK);
    click(byText(host, "button", "Open the post"));
    await settle();
    expect(host.querySelector('[data-testid="share-variant"] a')?.textContent).toContain(
      "(opens in a new tab)",
    );
  });

  it("shows stored script tags and javascript links as inert text", async () => {
    const body = '<script>alert(1)</script><a href="javascript:alert(2)">x</a>';
    stubApi({ sharePreview: () => preview({ variants: [variant({ text: text(body) })] }) });
    const { host } = await openApp("/share/preview");
    await settle();
    expect(host.textContent).toContain(body);
    expect(host.querySelector("script, a[href^='javascript:']")).toBeNull();
  });

  it("says nothing of a schedule a draft does not have", async () => {
    stubApi({ sharePreview: () => preview({ variants: [variant({ schedule: null })] }) });
    const { host } = await openApp("/share/preview");
    await settle();
    expect(host.textContent).not.toContain("Planned for");
  });
});

const sent = (stub: ReturnType<typeof stubApi>) =>
  callsTo(stub, "POST", "/api/share/preview/comment").map((call) => JSON.parse(String(call[1]?.body)));
const write = (name: string, body: string) => {
  typeInto(field("share-comment-name"), name);
  typeInto(field("share-comment-body"), body);
  click(byId("share-comment-send") as HTMLElement);
};

describe("the comments of a preview", () => {
  it("sends the typed name with the words, thanks, and keeps the name for the next one", async () => {
    const stub = stubApi({ sharePreview: () => preview() });
    const { host } = await openApp("/share/preview");
    await settle();
    write(" Sam ", "Looks good to me");
    await settle();
    expect(sent(stub)).toEqual([{ name: "Sam", body: "Looks good to me" }]);
    expect(host.textContent).toContain("Your comment was sent. Thank you.");
    expect((field("share-comment-body") as HTMLTextAreaElement).value).toBe("");
    expect((field("share-comment-name") as unknown as HTMLInputElement).value).toBe(" Sam ");
  });

  it.each([
    ["no name", "", "A note"],
    ["no words", "Sam", ""],
  ])("sends nothing with %s", async (_title, name, body) => {
    const stub = stubApi({ sharePreview: () => preview() });
    await openApp("/share/preview");
    await settle();
    write(name, body);
    await settle();
    expect(sent(stub)).toEqual([]);
  });
});

describe("a comment the preview cannot take", () => {
  it("is not offered while the link is at its limit", async () => {
    stubApi({ sharePreview: () => preview({ can_comment: false }) });
    const { host } = await openApp("/share/preview");
    await settle();
    expect(host.textContent).toContain("This link cannot take more comments for now.");
    expect(byId("share-comment-body")).toBeNull();
  });

  it.each([
    ["too_many_requests", 429, "Too many tries"],
    ["not_found", 404, "We could not send your comment"],
  ])("a %s refusal keeps the words and says why", async (code, status, words) => {
    stubApi({ sharePreview: () => preview(), shareComment: () => refusal(code, status) });
    const { host } = await openApp("/share/preview");
    await settle();
    typeInto(field("share-comment-name"), "Sam");
    typeInto(field("share-comment-body"), "A note");
    click(byId("share-comment-send") as HTMLElement);
    await settle();
    expect(host.textContent).toContain(words);
    expect((field("share-comment-body") as HTMLTextAreaElement).value).toBe("A note");
  });

  it("stops typing at the length the server accepts", async () => {
    stubApi({ sharePreview: () => preview() });
    await openApp("/share/preview");
    await settle();
    expect((field("share-comment-body") as HTMLTextAreaElement).maxLength).toBe(2000);
  });

  it.each([
    ["a lost answer", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["a server failure", () => refusal("internal_error", 500)],
  ])("after %s says the comment may have been sent", async (_name, shareComment) => {
    stubApi({ sharePreview: () => preview(), shareComment });
    const { host } = await openApp("/share/preview");
    await settle();
    typeInto(field("share-comment-name"), "Sam");
    typeInto(field("share-comment-body"), "A note");
    click(byId("share-comment-send") as HTMLElement);
    await settle();
    expect(host.textContent).toContain("Your comment may have been sent");
    expect(host.textContent).toContain("Sending it again can post it twice.");
    expect(host.textContent).not.toContain("Nothing was changed");
  });
});

describe("the shared preview page: links that cannot be used", () => {
  it.each([
    ["dead", "This link no longer works here."],
    ["consumed", "This link was already opened on another device."],
  ])("a %s open answers its one text and no action", async (state, words) => {
    stubApi({ shareOpen: () => json({ data: { state } }) });
    const { host } = await openApp(LINK);
    click(byText(host, "button", "Open the post"));
    await settle();
    expect(host.textContent).toContain(words);
  });

  it("a session that ended while reading shows the one dead text", async () => {
    stubApi({ sharePreview: () => refusal("unauthenticated", 401) });
    const { host } = await openApp("/share/preview");
    await settle();
    expect(host.textContent).toContain("This link no longer works here.");
  });
});
