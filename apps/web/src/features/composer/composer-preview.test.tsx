import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { click, closeApp, json, mediaRow, openApp, settle } from "../../../test/support/app";
import {
  allById,
  byId,
  CH,
  detailOf,
  POST,
  PROVIDER_LIST,
  stubComposerApi,
  variantRow,
} from "../../../test/support/composer-api";

afterEach(() => {
  closeApp();
  vi.useRealTimers();
});

const PICTURE = "0190a000-0000-7000-8000-0000000001a1";
const FILM = "0190a000-0000-7000-8000-0000000001a2";
const rows: Record<string, ReturnType<typeof mediaRow>> = {
  [PICTURE]: mediaRow({ id: PICTURE }),
  [FILM]: mediaRow({ id: FILM, mime: "video/mp4", file_name: "film.mp4", derivatives: {} }),
};
const medium = (media_id: string, position = 0) => ({ position, media_id, alt_text: "A dog", crop: null });
const CARD = {
  uri: "https://example.com/a",
  title: "Page title",
  description: "<b>Page words</b>",
  image: { media_id: PICTURE, sha256: "a".repeat(64) },
};

const MARKS = { warning_setting: "spoiler_text", sensitive_setting: "sensitive" };

async function open(change: Record<string, unknown> = {}, marks: Record<string, string> = MARKS) {
  const providers = PROVIDER_LIST.map((one) =>
    one.id === "thread_net" ? { ...one, follow_ups_are_messages: true, ...marks } : one,
  );
  stubComposerApi({
    providers: () => json({ data: providers }),
    answer: (call) => {
      if (call.method !== "GET") return undefined;
      if (call.path === `posts/${POST}`) return detailOf([variantRow(CH.thread, "Words", change)]);
      const row = rows[call.path.replace("media/", "")];
      return row ? json({ data: row }) : undefined;
    },
  });
  await openApp(`/w/w1/posts/${POST}/edit`);
  await settle();
}

const card = () => byId("preview-card");
const inCard = (selector: string) => card()?.querySelector(selector) ?? null;

describe("the preview", () => {
  it("shows the files, a video in the browser's own player", async () => {
    await open({ media: [medium(PICTURE), medium(FILM, 1)] });
    expect(inCard("img")?.getAttribute("src")).toBe(
      `/api/v1/workspaces/w1/media/${PICTURE}/derivatives/thumb`,
    );
    expect(inCard("img")?.getAttribute("alt")).toBe("A dog");
    const film = inCard("video");
    expect(film?.getAttribute("src")).toBe(`/api/v1/workspaces/w1/media/${FILM}/original`);
    expect(film?.hasAttribute("controls")).toBe(true);
    expect(film?.hasAttribute("autoplay")).toBe(false);
  });

  it("shows a file that was still being prepared once it is ready", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    rows[PICTURE] = mediaRow({ id: PICTURE, state: "processing", derivatives: {} });
    await open({ media: [medium(PICTURE)] });
    expect(inCard("img")).toBeNull();
    rows[PICTURE] = mediaRow({ id: PICTURE });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    await settle();
    expect(inCard("img")).not.toBeNull();
  });

  it("shows the follow-ups and says when they go as messages", async () => {
    await open({
      parts: [
        { kind: "thread_reply", text: "Second part" },
        { kind: "first_comment", text: "A comment" },
      ],
    });
    expect(allById("preview-part").map((part) => part.textContent)).toEqual([
      expect.stringContaining("Second part"),
      expect.stringContaining("A comment"),
    ]);
    expect(byId("preview-messages")).not.toBeNull();
  });

  it("covers everything behind a content warning until it is opened", async () => {
    await open({ settings: { spoiler_text: "Plot" }, media: [medium(PICTURE)] });
    expect(card()?.textContent).toContain("Plot");
    expect(card()?.textContent).not.toContain("Words");
    expect(inCard("img")).toBeNull();
    const show = byId("preview-cover") as HTMLElement;
    expect(show.getAttribute("aria-expanded")).toBe("false");
    await click(show);
    expect(show.getAttribute("aria-expanded")).toBe("true");
    expect(card()?.textContent).toContain("Words");
    expect(inCard("img")).not.toBeNull();
  });
});

describe("the preview of a warning", () => {
  it("covers by the settings the network marks, whatever their names", async () => {
    const marks = { warning_setting: "tag", sensitive_setting: "adult" };
    await open({ settings: { tag: "Plot", spoiler_text: "Other" }, media: [medium(PICTURE)] }, marks);
    expect(card()?.textContent).toContain("Plot");
    expect(card()?.textContent).not.toContain("Words");
  });

  it("covers only the files of a sensitive post", async () => {
    await open({ settings: { sensitive: true }, media: [medium(PICTURE)] });
    expect(card()?.textContent).toContain("Words");
    expect(inCard("img")).toBeNull();
    await click(byId("preview-cover") as HTMLElement);
    expect(inCard("img")).not.toBeNull();
  });
});

describe("the preview of a link and of a type", () => {
  it("shows the card with plain words and a safe link", async () => {
    await open({ card: CARD });
    const shown = byId("link-card");
    expect(shown?.textContent).toContain("Page title");
    expect(shown?.textContent).toContain("<b>Page words</b>");
    expect(shown?.querySelector("b")).toBeNull();
    expect(shown?.querySelector("a")?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(shown?.querySelector("a")?.getAttribute("href")).toBe(CARD.uri);
  });

  it("waits for the card's picture to be prepared before showing it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    rows[PICTURE] = mediaRow({ id: PICTURE, state: "processing", derivatives: {} });
    await open({ card: CARD });
    expect(byId("link-card")?.querySelector("img")).toBeNull();
    expect(byId("link-card-waiting")).not.toBeNull();
    rows[PICTURE] = mediaRow({ id: PICTURE });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    await settle();
    expect(byId("link-card")?.querySelector("img")).not.toBeNull();
  });

  it("says a type the network does not take cannot be previewed", async () => {
    await open({ post_type: "video", media: [medium(FILM)] });
    expect(card()?.textContent).not.toContain("Preview unavailable");
    closeApp();
    stubComposerApi({
      answer: (call) =>
        call.method === "GET" && call.path === `posts/${POST}`
          ? detailOf([variantRow(CH.short, "Words", { post_type: "video" })])
          : undefined,
    });
    await openApp(`/w/w1/posts/${POST}/edit`);
    await settle();
    expect(card()?.textContent).toContain("Preview unavailable for this type");
    expect(card()?.textContent).not.toContain("Words");
  });
});
