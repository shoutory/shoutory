import { afterEach, describe, expect, it } from "vitest";
import { channelPage, click, closeApp, json, openApp, settle, stubApi } from "../../test/support/app";
import {
  byId,
  CH,
  CHANNELS,
  detailOf,
  POST,
  stubComposerApi,
  variantRow,
} from "../../test/support/composer-api";

afterEach(closeApp);

const press = async (id: string) => {
  await click(byId(id) as HTMLElement);
  await settle();
};
const QUEUE = {
  id: "queue-1",
  name: "Morning posts",
  tz: "Europe/Berlin",
  paused: false,
  version: 1,
  slots: [{ weekday: 1, local_time: "09:00" }],
  channel_ids: [CH.short],
};

// A screen over the composer's answers, with the lists these buttons wait on left empty or short.
async function screen(path: string) {
  stubComposerApi({
    channelList: () => channelPage(CHANNELS, null, []),
    answer: (call) => {
      if (call.method !== "GET") return undefined;
      if (call.path === `posts/${POST}`) return detailOf([variantRow(CH.short, "Short words")]);
      if (call.path === "queues") return json({ data: [QUEUE] });
      if (call.path === "posts") return json({ data: [], meta: { next_cursor: null } });
      if (call.path === "recurrence-rules") return json({ data: [] });
      if (call.path === "rss-feeds") return json({ data: { items: [] } });
      return undefined;
    },
  });
  await openApp(path);
  await settle();
}

const VARIANT = {
  ref: 0,
  channel_name: "Company page",
  locale: "en",
  post_type: "post",
  text: [{ kind: "text", text: "Hello" }],
  parts: [],
  media: [],
  published_at: null,
  schedule: null,
};
const SHARE = {
  data: { variants: [VARIANT], can_comment: true, expires_at: "2026-12-30T10:00:00.000Z" },
};

describe("a button that cannot be pressed says why", () => {
  it.each([
    [
      "the composer's Add to queue",
      async () => {
        await screen(`/w/w1/posts/${POST}/edit`);
        await press("queue-add");
      },
      "queue-add-confirm",
      "Choose a queue first.",
    ],
    [
      "Add feed",
      async () => {
        await screen("/w/w1/rss");
        await press("rss-add");
      },
      "rss-add-submit",
      "Choose at least one channel first.",
    ],
    [
      "the recurring post's Save",
      async () => {
        await screen("/w/w1/recurring");
        await press("recurring-new");
      },
      "recurring-save",
      "Complete the fields above first.",
    ],
    [
      "a shared preview's Send comment",
      async () => {
        stubApi({ sharePreview: () => json(SHARE) });
        await openApp("/share/preview");
        await settle();
      },
      "share-comment-send",
      "Write your name and your comment first.",
    ],
  ])("%s", async (_what, open, id, words) => {
    await open();
    const button = byId(id) as HTMLElement;
    expect(button.getAttribute("aria-disabled")).toBe("true");
    const said = document.getElementById(button.getAttribute("aria-describedby") ?? "");
    expect(said?.textContent).toBe(words);
  });
});
