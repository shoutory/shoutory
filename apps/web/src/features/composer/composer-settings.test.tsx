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
