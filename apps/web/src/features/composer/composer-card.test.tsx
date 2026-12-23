import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  click,
  closeApp,
  json,
  mediaPage,
  mediaRow,
  openApp,
  refusal,
  settle,
} from "../../../test/support/app";
import {
  allById,
  byId,
  CH,
  callsOf,
  detailOf,
  POST,
  PROVIDER_LIST,
  stubComposerApi,
  typeInto,
  variantRow,
} from "../../../test/support/composer-api";

afterEach(() => {
  closeApp();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const PICTURE = "0190a000-0000-7000-8000-0000000001a1";
const LINK = "https://example.com/a";
const CARD = {
  uri: LINK,
  title: "Page title",
  description: "Page words",
  image: { media_id: PICTURE, sha256: "a".repeat(64) },
};

interface Setup {
  text?: string;
  stored?: Record<string, unknown>;
  read?: () => Response | Promise<Response>;
  picture?: () => Response;
  locale?: "en" | "ar";
}

async function open({ text = `See ${LINK}.`, stored = {}, read, picture, locale = "en" }: Setup = {}) {
  const providers = PROVIDER_LIST.map((one) =>
    one.id === "thread_net" ? { ...one, capabilities: [...one.capabilities, "link_card"] } : one,
  );
  const stub = stubComposerApi({
    providers: () => json({ data: providers }),
    mediaList: () => mediaPage([mediaRow({ id: PICTURE })]),
    answer: (call) => {
      if (call.path === "link-card") return (read ?? (() => json({ data: { card: CARD } })))();
      if (call.method === "PATCH") {
        return json({ data: { id: POST, version_id: POST, pending_changes: [] } });
      }
      if (call.path === `posts/${POST}`) return detailOf([variantRow(CH.thread, text, stored)]);
      if (call.path === `media/${PICTURE}`) {
        return picture?.() ?? json({ data: mediaRow({ id: PICTURE }) });
      }
      return undefined;
    },
  });
  await openApp(`/w/w1/posts/${POST}/edit`, locale);
  await settle();
  await click(allById("tab-channel")[0] as HTMLElement);
  await settle();
  return stub;
}

const press = async (id: string) => {
  await click(byId(id) as HTMLElement);
  await settle();
};
const input = (id: string) => document.querySelector<HTMLInputElement>(`[data-testid="${id}"]`);
const editor = () => byId("card-editor");

describe("reading the card of a link", () => {
  it("offers the links of the text and reads the one picked", async () => {
    const stub = await open();
    expect(byId("card-pick")?.textContent).toContain(LINK);
    await press("card-pick");
    const [asked] = callsOf(stub, "POST", "/link-card");
    expect(asked?.body).toEqual({ url: LINK });
    expect(asked?.headers["Idempotency-Key"]).toBeTruthy();
    expect(input("card-title")?.value).toBe("Page title");
    expect(byId("link-card")?.textContent).toContain("Page words");
  });

  it("reads a pasted link and saves the card with the post", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stub = await open({ text: "Words" });
    typeInto(input("card-link") as HTMLInputElement, LINK);
    await settle();
    await press("card-get");
    typeInto(input("card-title") as HTMLInputElement, "My title");
    await settle();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    const saved = JSON.stringify(callsOf(stub, "PATCH", "/posts/").at(-1)?.body);
    expect(saved).toContain("My title");
    expect(saved).toContain(LINK);
  });
});

describe("saving a card", () => {
  it("waits with the save until the card's picture is ready", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let state = "processing";
    const picture = () => json({ data: mediaRow({ id: PICTURE, state, derivatives: {} }) });
    const stub = await open({ picture });
    await press("card-pick");
    const wait = (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    await wait(2500);
    expect(callsOf(stub, "PATCH", "/posts/")).toHaveLength(0);
    state = "ready";
    await wait(4000);
    await settle();
    await wait(2500);
    expect(callsOf(stub, "PATCH", "/posts/")).toHaveLength(1);
  });

  it("says a page gives no card", async () => {
    await open({ read: () => json({ data: { card: null } }) });
    await press("card-pick");
    expect(byId("card-none")?.textContent).toBe("This page gives no card.");
    expect(byId("link-card")).toBeNull();
  });

  it("says why a read was refused and leaves the text writable", async () => {
    await open({ read: () => refusal("too_many_requests", 429) });
    await press("card-pick");
    expect(editor()?.textContent).toContain("Too many cards were asked for");
    expect(byId("composer-variant-text")?.hasAttribute("readonly")).toBe(false);
  });

  it("shows it is reading after a moment", async () => {
    await open({ read: () => new Promise<Response>(() => undefined) });
    await press("card-pick");
    await act(() => new Promise((done) => setTimeout(done, 350)));
    expect(editor()?.querySelector('[role="status"]')?.textContent).toContain("Reading the page");
  });

  it("is not asked without a connection", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const stub = await open();
    expect(byId("card-get")?.getAttribute("aria-disabled")).toBe("true");
    expect(byId("card-pick")?.getAttribute("aria-disabled")).toBe("true");
    await press("card-pick");
    expect(callsOf(stub, "POST", "/link-card")).toHaveLength(0);
  });
});

describe("changing a card", () => {
  it("takes the picture off and puts it back", async () => {
    await open({ stored: { card: CARD } });
    expect(byId("link-card")?.querySelector("img")).not.toBeNull();
    await press("card-image-remove");
    expect(byId("link-card")?.querySelector("img")).toBeNull();
    await press("card-undo");
    expect(byId("link-card")?.querySelector("img")).not.toBeNull();
  });

  it("removes the card and puts it back", async () => {
    await open({ stored: { card: CARD } });
    await press("card-remove");
    expect(byId("link-card")).toBeNull();
    await press("card-undo");
    expect(byId("link-card")?.textContent).toContain("Page title");
  });

  it("keeps the focus in the card when the pressed button goes away", async () => {
    await open();
    await press("card-pick");
    expect(document.activeElement).toBe(editor());
    await press("card-remove");
    expect(document.activeElement).toBe(byId("card-undo"));
    await press("card-undo");
    expect(document.activeElement).toBe(editor());
  });

  it("says its link opens a new tab", async () => {
    await open({ stored: { card: CARD } });
    expect(byId("link-card")?.querySelector("a")?.textContent).toContain("(opens in a new tab)");
  });

  it("says a card does not go with files", async () => {
    await open({ stored: { card: CARD } });
    await press("media-add-library");
    await press("library-add");
    expect(editor()?.textContent).toContain("A link card is not sent while the post has files.");
    expect(byId("card-title")).toBeNull();
  });

  it("is named in Arabic", async () => {
    await open({ locale: "ar" });
    expect(editor()?.textContent).toContain("بطاقة الرابط");
  });
});
