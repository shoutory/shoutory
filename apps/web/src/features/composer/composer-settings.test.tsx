import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { click, closeApp, json, openApp, settle } from "../../../test/support/app";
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
  vi.useRealTimers();
});

const DECLARED = [
  { key: "sensitive", type: "boolean", default: false, allowed: null },
  { key: "spoiler_text", type: "string", default: "", allowed: null },
  { key: "visibility", type: "string", default: "default", allowed: ["default", "private"] },
];

async function open(settings: unknown[], stored: Record<string, unknown> = {}, locale: "en" | "ar" = "en") {
  const providers = PROVIDER_LIST.map((one) => (one.id === "thread_net" ? { ...one, settings } : one));
  const stub = stubComposerApi({
    providers: () => json({ data: providers }),
    answer: (call) => {
      if (call.method === "PATCH") {
        return json({ data: { id: POST, version_id: POST, pending_changes: [] } });
      }
      return call.path === `posts/${POST}`
        ? detailOf([variantRow(CH.thread, "Words", { settings: stored })])
        : undefined;
    },
  });
  await openApp(`/w/w1/posts/${POST}/edit`, locale);
  await settle();
  await click(allById("tab-channel")[0] as HTMLElement);
  await settle();
  return stub;
}

const field = (id: string) => document.querySelector<HTMLInputElement>(`[data-testid="${id}"]`);

describe("the settings of a channel", () => {
  it("are drawn by their type, with the value the post holds", async () => {
    await open(DECLARED, { spoiler_text: "Plot", sensitive: true });
    expect(field("setting-spoiler_text")?.value).toBe("Plot");
    expect(byId("setting-sensitive")?.querySelector("input")?.checked).toBe(true);
    expect(byId("setting-visibility")?.textContent).toContain("Your account's default");
  });

  it("are not drawn where the network declares none", async () => {
    await open([]);
    expect(byId("channel-settings")).toBeNull();
  });

  it("can be undone by choosing the default again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stub = await open(DECLARED, { spoiler_text: "Plot" });
    typeInto(field("setting-spoiler_text") as HTMLInputElement, "");
    await settle();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    const [saved] = callsOf(stub, "PATCH", "/posts/");
    const body = saved?.body as { draft: { variants: { settings: unknown }[] } } | undefined;
    expect(body?.draft.variants[0]?.settings).toEqual({});
  });

  it("are named in Arabic", async () => {
    await open(DECLARED, {}, "ar");
    expect(byId("channel-settings")?.textContent).toContain("تحذير المحتوى");
  });
});

const RULED = [
  { key: "embed_title", type: "string", default: "", allowed: null, max_length: 256 },
  { key: "embed_text", type: "string", default: "", allowed: null, max_length: 4096 },
  { key: "embed_link", type: "string", default: "", allowed: null, max_length: 2048, link: true },
];

async function typedLink(value: string) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const stub = await open(RULED);
  const link = field("setting-embed_link") as HTMLInputElement;
  await act(async () => link.focus());
  typeInto(link, value);
  await settle();
  const save = async () => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    return callsOf(stub, "PATCH", "/posts/").map((call) => {
      const body = call.body as { draft: { variants: { settings: unknown }[] } };
      return body.draft.variants[0]?.settings;
    });
  };
  return { link, save };
}

describe("a setting of text with a rule", () => {
  it("is drawn with nothing that cuts it, a long one as an area and a link as an address", async () => {
    await open(RULED);
    expect(field("setting-embed_title")?.hasAttribute("maxlength")).toBe(false);
    expect(field("setting-embed_text")?.tagName).toBe("TEXTAREA");
    expect(field("setting-embed_text")?.hasAttribute("maxlength")).toBe(false);
    expect(field("setting-embed_link")?.type).toBe("url");
    expect(field("setting-embed_link")?.getAttribute("dir")).toBe("ltr");
  });

  // A link typed last must not be lost when the page is left without leaving the field.
  it("saves a whole link while the field still has the focus", async () => {
    const { save } = await typedLink("https://example.com/a");
    expect(await save()).toEqual([{ embed_link: "https://example.com/a" }]);
  });

  // A save with half an address would be refused.
  it("never saves half an address, typed or left", async () => {
    const { link, save } = await typedLink("https://");
    expect(await save()).toEqual([]);
    expect(byId("channel-settings")?.textContent).not.toContain("Enter a full link");
    await act(async () => link.blur());
    expect(await save()).toEqual([]);
    expect(byId("channel-settings")?.textContent).toContain("Enter a full link");
    expect(link.value).toBe("https://");
  });

  it("says at the field that a text is no link", async () => {
    const { link } = await typedLink("soon");
    await act(async () => link.blur());
    await settle();
    expect(byId("channel-settings")?.textContent).toContain(
      "Enter a full link that starts with https:// or http://.",
    );
  });

  it.each([
    ["en", ["Embed title", "Embed text", "Embed link"]],
    ["ar", ["عنوان البطاقة المضمّنة", "نص البطاقة المضمّنة", "رابط البطاقة المضمّنة"]],
  ] as const)("is named in %s", async (locale, names) => {
    await open(RULED, {}, locale);
    for (const name of names) expect(byId("channel-settings")?.textContent).toContain(name);
  });
});

describe("a text over its setting's length", () => {
  const SHORT = [{ key: "embed_title", type: "string", default: "", allowed: null, max_length: 5 }];
  const typed = async (value: string) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stub = await open(SHORT);
    const title = field("setting-embed_title") as HTMLInputElement;
    await act(async () => title.focus());
    typeInto(title, value);
    await settle();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    const saved = callsOf(stub, "PATCH", "/posts/").map((call) => {
      const body = call.body as { draft: { variants: { settings: unknown }[] } };
      return body.draft.variants[0]?.settings;
    });
    return { stub, title, saved };
  };

  it("is kept whole, never saved or sent, and named in the checks with how far over it is", async () => {
    const { stub, title, saved } = await typed("ab😀cd");
    expect(title.value).toBe("ab😀cd");
    expect(saved).toEqual([]);
    const checks = byId("composer-checks")?.textContent?.replace(/[⁨⁩]/g, "");
    expect(checks).toContain("“Embed title” is too long for Thread One");
    expect(checks).toContain("1 over");
    await click(byId("publish-now") as HTMLElement);
    await settle();
    expect(callsOf(stub, "POST", `/posts/${POST}/publish`)).toHaveLength(0);
  });

  it("saves a text at the limit, an emoji counted as the network counts it", async () => {
    const { saved } = await typed("ab😀c");
    expect(saved).toEqual([{ embed_title: "ab😀c" }]);
  });
});

const SAVED = "https://example.com/old";

describe("a text that is no link over a saved link", () => {
  it("stops the sending, also after its tab is left", async () => {
    const stub = await open(RULED, { embed_link: SAVED });
    const link = field("setting-embed_link") as HTMLInputElement;
    await act(async () => link.focus());
    typeInto(link, "example.com/new");
    await settle();
    await click(byId("publish-now") as HTMLElement);
    await settle();
    expect(callsOf(stub, "POST", `/posts/${POST}/publish`)).toHaveLength(0);
    expect(document.body.textContent).toContain("Enter a full link in “Embed link”");
    await act(async () => link.blur());
    await click(byId("tab-all") as HTMLElement);
    await settle();
    await click(byId("publish-now") as HTMLElement);
    await settle();
    expect(callsOf(stub, "POST", `/posts/${POST}/publish`)).toHaveLength(0);
    await click(allById("tab-channel")[0] as HTMLElement);
    await settle();
    expect(field("setting-embed_link")?.value).toBe("example.com/new");
  });

  // The start of a link is a link too, and it is handed on as it is typed.
  it("leaves the saved link in the draft when the field is left", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stub = await open(RULED, { embed_link: SAVED });
    const link = field("setting-embed_link") as HTMLInputElement;
    await act(async () => link.focus());
    typeInto(link, "https://a");
    await settle();
    typeInto(link, "https://a b");
    await settle();
    await act(async () => link.blur());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    for (const call of callsOf(stub, "PATCH", "/posts/")) {
      const body = call.body as { draft: { variants: { settings: unknown }[] } };
      expect(body.draft.variants[0]?.settings).toEqual({ embed_link: SAVED });
    }
    expect(link.value).toBe("https://a b");
  });
});
