import { afterEach, describe, expect, it } from "vitest";
import {
  channelPage,
  click,
  closeApp,
  json,
  mediaPage,
  mediaRow,
  openApp,
  settle,
} from "../../../test/support/app";
import {
  allById,
  byId,
  CH,
  CHANNELS,
  detailOf,
  POST,
  PROVIDER_LIST,
  stubComposerApi,
  variantRow,
} from "../../../test/support/composer-api";

afterEach(closeApp);

const FILE = "0190a000-0000-7000-8000-0000000000f1";
const attached = [{ position: 0, media_id: FILE, alt_text: null, crop: null }];

interface Setup {
  /** What the channel's provider row says on top of the usual one. */
  provider?: Record<string, unknown>;
  channel?: Record<string, unknown>;
  variant?: Record<string, unknown>;
  fit?: Record<string, unknown>;
}

async function open({ provider = {}, channel = {}, variant = {}, fit }: Setup) {
  const providers = PROVIDER_LIST.map((one) => (one.id === "thread_net" ? { ...one, ...provider } : one));
  const channels = CHANNELS.map((one) => (one.id === CH.thread ? { ...one, ...channel } : one));
  stubComposerApi({
    providers: () => json({ data: providers }),
    channelList: () => channelPage(channels, null, []),
    mediaList: () => mediaPage([mediaRow({ id: FILE })]),
    medium: () => json({ data: { ...mediaRow({ id: FILE }), post_count: 0 } }),
    mediaFit: () => mediaPage(fit ? [{ channel_id: CH.thread, ok: true, ...fit }] : []),
    answer: (call) =>
      call.method === "GET" && call.path === `posts/${POST}`
        ? detailOf([variantRow(CH.thread, "Twelve chars", variant)])
        : undefined,
  });
  await openApp(`/w/w1/posts/${POST}/edit`);
  await settle();
  await click(allById("tab-channel")[0] as HTMLElement);
  await settle();
}

const counter = () => byId("variant-counter")?.textContent;
const altField = () => document.querySelector<HTMLInputElement>('[data-testid="media-alt"]');

describe("the counter counts what the server counts", () => {
  const limits = { text_length: 280, caption_length: 100 };

  it.each([
    ["no file", [], "12 of 280"],
    ["a file, where a caption is shorter", attached, "12 of 100"],
  ])("with %s", async (_name, media, words) => {
    await open({ provider: { limits }, variant: { media } });
    expect(counter()).toContain(words);
  });

  it("adds a setting the network counts in the limit of every message", async () => {
    await open({
      provider: { limits, settings_in_text_limit: ["spoiler_text"] },
      variant: { settings: { spoiler_text: "warn" } },
    });
    expect(counter()).toContain("16 of 280");
  });

  it("holds a channel to the limits its own server states", async () => {
    await open({ provider: { limits }, channel: { limits: { text_length: 900 } } });
    expect(counter()).toContain("12 of 900");
  });
});

describe("alt text is asked only where the network carries it", () => {
  it.each([
    ["none", 0, null],
    ["its own length", 1500, "1500"],
  ])("a channel with %s", async (_name, length, most) => {
    await open({ provider: { limits: { alt_length: length } }, variant: { media: attached } });
    expect(altField()?.getAttribute("maxlength") ?? null).toBe(most);
  });
});

describe("what the writer is told about how it goes out", () => {
  it("says a follow-up is a message of its own where the network has no reply", async () => {
    await open({ provider: { follow_ups_are_messages: true } });
    expect(byId("follow-ups-as-messages")?.textContent).toContain("new message");
  });

  it("says nothing of it where a part is a reply", async () => {
    await open({});
    expect(byId("follow-ups-as-messages")).toBeNull();
  });

  it("says a video post with no file needs one", async () => {
    await open({
      provider: { capabilities: ["text", "image", "video"] },
      variant: { post_type: "video", media: [] },
    });
    expect(document.body.textContent).toContain("This kind of post needs one.");
  });

  it("says a picture goes as a smaller copy", async () => {
    await open({ variant: { media: attached }, fit: { fitted: true } });
    expect(byId("media-fitted")?.textContent).toContain("smaller copy");
    expect(byId("media-fitted")?.textContent).toContain("Thread One");
  });
});
