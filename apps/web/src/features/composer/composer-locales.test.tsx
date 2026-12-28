import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { click, closeApp, json, openApp, refusal, settle } from "../../../test/support/app";
import {
  allById,
  byId,
  CH,
  callsOf,
  field,
  POST,
  stubComposerApi,
  typeInto,
  VERSION_1,
  VERSION_2,
  variantRow,
} from "../../../test/support/composer-api";

afterEach(() => {
  vi.restoreAllMocks();
  closeApp();
});

const TARGET = "0190a000-0000-7000-8000-00000000e00";
const target = (
  at: number,
  locale: string,
  change: Record<string, unknown> = {},
  channel: string = CH.short,
) => ({
  variant_id: `${TARGET}${at}`,
  channel_id: channel,
  locale,
  schedule_state: "draft",
  published_at: null,
  due_at: null,
  due_tz: null,
  hold_reason: null,
  actions: ["schedule", "publish_now", "duplicate"],
  ...change,
});
const TWO = [
  variantRow(CH.short, "English words", { locale: "en" }),
  variantRow(CH.short, "كلمات عربية", { locale: "ar" }),
];

// Two channels, so the language field is judged on its own and not on two tabs of one channel.
const APART = [
  variantRow(CH.short, "English words", { locale: "en" }),
  variantRow(CH.thread, "كلمات عربية", { locale: "ar" }),
];
const apart = (change: Record<string, unknown> = {}) => [
  target(1, "en", change),
  target(2, "ar", {}, CH.thread),
];

async function open(
  locale: "en" | "ar",
  targets: ReturnType<typeof target>[],
  onPatch?: () => Response,
  variants = TWO,
) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const stub = stubComposerApi({
    answer: (call) => {
      if (call.method === "GET" && call.path === `posts/${POST}`) {
        return json({
          data: { id: POST, status: "draft", current_version_id: VERSION_1, variants, targets },
        });
      }
      if (call.method === "PATCH") {
        return onPatch?.() ?? json({ data: { id: POST, version_id: VERSION_2, pending_changes: [] } });
      }
      return undefined;
    },
  });
  await openApp(`/w/w1/posts/${POST}/edit`, locale);
  await settle();
  return stub;
}

const commit = async (id: string) => {
  act(() => field(id).blur());
  await settle();
};
const tab = async (at: number) => {
  await click(allById("tab-channel")[at] as HTMLElement);
  await settle();
};
const after = async (ms: number) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};

describe("two languages of one channel", () => {
  it.each(["en", "ar"] as const)(
    "two variants of one channel and two locales are two tabs, edit and preview apart, and save as one draft in %s",
    async (language) => {
      const stub = await open(language, [target(1, "en"), target(2, "ar")]);
      const tabs = allById("tab-channel");
      expect(tabs).toHaveLength(2);
      expect(tabs[0]?.textContent).toContain("en");
      expect(tabs[1]?.textContent).toContain("ar");
      await tab(1);
      expect(field("composer-variant-text").value).toBe("كلمات عربية");
      typeInto(field("composer-variant-text"), "Arabic words changed");
      await settle();
      await tab(0);
      expect(field("composer-variant-text").value).toBe("English words");
      expect(byId("preview-card")?.textContent).toContain("English words");
      await after(2000);
      const [saved] = callsOf(stub, "PATCH", `/posts/${POST}`);
      const body = saved?.body as { draft: { variants: { locale: string | null; text: string }[] } };
      const sent = body.draft.variants;
      expect(sent.map((one) => [one.locale, one.text])).toEqual([
        ["en", "English words"],
        ["ar", "Arabic words changed"],
      ]);
      expect(callsOf(stub, "PATCH", `/posts/${POST}`)).toHaveLength(1);
    },
  );
});

describe("the language field of a variant", () => {
  it.each(["en", "ar"] as const)(
    "is disabled for a variant with a record and open for one without, in %s",
    async (language) => {
      await open(
        language,
        apart({ schedule_state: "settled", published_at: "2026-11-28T08:00:00.000Z" }),
        undefined,
        APART,
      );
      await tab(0);
      expect(field("variant-locale").getAttribute("aria-disabled")).toBe("true");
      expect(field("variant-locale").readOnly).toBe(true);
      await tab(1);
      expect(field("variant-locale").getAttribute("aria-disabled")).toBeNull();
      expect(field("variant-locale").readOnly).toBe(false);
    },
  );

  it("shows the refusal when the server says the variant has a record, and keeps the language it had", async () => {
    await open("en", apart(), () => refusal("conflict", 409, { reason: "variant_has_history" }), APART);
    await tab(1);
    typeInto(field("variant-locale"), "fr");
    await commit("variant-locale");
    await after(2000);
    await settle();
    expect(byId("variant-locale-refusal")?.textContent).toContain("posting record");
    expect(field("variant-locale").value).toBe("ar");
  });
});

const WITH_FILE = [
  variantRow(CH.short, "English words", { locale: "en" }),
  variantRow(CH.short, "كلمات عربية", {
    locale: "ar",
    media: [{ position: 0, media_id: "0190a000-0000-7000-8000-0000000000f1", alt_text: null, crop: null }],
  }),
];

describe("removing one language variant", () => {
  it.each(["en", "ar"] as const)(
    "shows what goes with it first, removes it on confirm and offers Undo until the save, in %s",
    async (language) => {
      await open(
        language,
        [target(1, "en"), target(2, "ar", { due_at: "2026-12-01T09:00:00.000Z", due_tz: "UTC" })],
        undefined,
        WITH_FILE,
      );
      await tab(1);
      await click(byId("variant-remove") as HTMLElement);
      await settle();
      expect(byId("variant-remove-impact")?.textContent).toMatch(/1/);
      expect(allById("tab-channel")).toHaveLength(2);
      await click(byId("variant-remove-confirm") as HTMLElement);
      await settle();
      expect(allById("tab-channel")).toHaveLength(1);
      await click(byId("variant-remove-undo") as HTMLElement);
      await settle();
      expect(allById("tab-channel")).toHaveLength(2);
      await tab(1);
      expect(field("composer-variant-text").value).toBe("كلمات عربية");
    },
  );

  it("drops the Undo once the removal is saved", async () => {
    await open("en", [target(1, "en"), target(2, "ar")], undefined, TWO);
    await tab(1);
    await click(byId("variant-remove") as HTMLElement);
    await click(byId("variant-remove-confirm") as HTMLElement);
    await settle();
    expect(byId("variant-remove-undo")).not.toBeNull();
    await after(2000);
    await settle();
    expect(byId("variant-remove-undo")).toBeNull();
  });

  it("is unavailable for a variant with a posting record, and says why", async () => {
    await open(
      "en",
      apart({ schedule_state: "settled", published_at: "2026-11-28T08:00:00.000Z" }),
      undefined,
      APART,
    );
    await tab(0);
    expect(byId("variant-remove")?.getAttribute("aria-disabled")).toBe("true");
    await click(byId("variant-remove") as HTMLElement);
    await settle();
    expect(byId("variant-remove-impact")).toBeNull();
    await tab(1);
    expect(byId("variant-remove")?.getAttribute("aria-disabled")).not.toBe("true");
  });
});

describe("removing a language that is still to be sent", () => {
  it("is unavailable until the channel is unscheduled, and says why", async () => {
    await open(
      "en",
      apart({ schedule_state: "needs_approval", due_at: "2026-12-01T09:00:00.000Z", due_tz: "UTC" }),
      undefined,
      APART,
    );
    await tab(0);
    const remove = byId("variant-remove") as HTMLElement;
    expect(remove.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(remove.getAttribute("aria-describedby") ?? "")?.textContent).toBe(
      "Unschedule this channel first, then remove the language.",
    );
    await click(remove);
    await settle();
    expect(byId("variant-remove-impact")).toBeNull();
  });
});

describe("the languages of a live post", () => {
  const live = () =>
    apart({
      schedule_state: "settled",
      published_at: "2026-11-28T08:00:00.000Z",
      actions: ["edit", "duplicate"],
    });
  const reasonOf = (element: HTMLElement) =>
    document.getElementById(element.getAttribute("aria-describedby") ?? "")?.textContent;

  it.each([
    ["en", "Languages cannot be added, removed or changed, because this post is already live."],
    ["ar", "لا يمكن إضافة اللغات أو إزالتها أو تغييرها لأن المنشور نُشر بالفعل."],
  ] as const)("are fixed on every tab, reachable and explained in %s", async (language, words) => {
    await open(language, live(), undefined, APART);
    for (const at of [0, 1]) {
      await tab(at);
      expect(field("variant-locale").readOnly).toBe(true);
      for (const id of ["variant-locale", "add-language-input", "add-language", "variant-remove"]) {
        const control = byId(id) as HTMLInputElement;
        expect(control.getAttribute("aria-disabled")).toBe("true");
        expect(control.disabled).toBe(false);
        expect(reasonOf(control)).toBe(words);
      }
      await click(byId("add-language") as HTMLElement);
      await click(byId("variant-remove") as HTMLElement);
      await settle();
      expect(allById("tab-channel")).toHaveLength(2);
      expect(byId("variant-remove-impact")).toBeNull();
    }
  });
});

describe("a refusal that is not about a language", () => {
  it("shows the normal save failure with a retry when a channel was removed and the server names a posting record", async () => {
    await open("en", apart(), () => refusal("conflict", 409, { reason: "variant_has_history" }), APART);
    const second = allById("picker-channel").find((row) => row.querySelector("input")?.value === CH.thread);
    await click(second as HTMLElement);
    await settle();
    await after(2000);
    await settle();
    expect(byId("save-failure")).not.toBeNull();
    expect(byId("variant-locale-refusal")).toBeNull();
    expect(allById("tab-channel")).toHaveLength(1);
  });
});

describe("adding a language", () => {
  const ONE = [variantRow(CH.short, "English words", { locale: "en" })];

  it.each(["en", "ar"] as const)(
    "offers the language the channel lacks and opens its tab with no text, no files and the default settings, in %s",
    async (language) => {
      await open(language, [target(1, "en")], undefined, ONE);
      await tab(0);
      expect(field("add-language-input").value).toBe("ar");
      await click(byId("add-language") as HTMLElement);
      await settle();
      expect(allById("tab-channel")).toHaveLength(2);
      expect(field("variant-locale").value).toBe("ar");
      expect(field("composer-variant-text").value).toBe("");
      expect(byId("variant-badge")?.getAttribute("data-overridden")).toBe("true");
    },
  );

  it("refuses a text that is not a language tag and adds nothing", async () => {
    await open("en", [target(1, "en")], undefined, ONE);
    await tab(0);
    typeInto(field("add-language-input"), "fr_CA!");
    await settle();
    await click(byId("add-language") as HTMLElement);
    await settle();
    expect(allById("tab-channel")).toHaveLength(1);
    expect(document.body.textContent).toContain("Enter a language tag");
  });
});

describe("changing the language of a variant", () => {
  it("refuses an empty language when the channel already has its Default variant", async () => {
    const both = [
      variantRow(CH.short, "Plain", { locale: null }),
      variantRow(CH.short, "English", { locale: "en" }),
    ];
    await open("en", [target(1, null as unknown as string), target(2, "en")], undefined, both);
    await tab(1);
    typeInto(field("variant-locale"), "");
    await commit("variant-locale");
    expect(document.body.textContent).toContain("already has a variant in that language");
    expect(allById("tab-channel")).toHaveLength(2);
    expect(allById("tab-channel")[1]?.textContent).toContain("en");
  });

  it("changes the language when the field is left or Enter is pressed, never on each letter, and keeps the field mounted", async () => {
    await open("en", apart(), undefined, APART);
    await tab(1);
    const input = field("variant-locale");
    typeInto(input, "f");
    typeInto(input, "fr");
    await settle();
    expect(allById("tab-channel")[1]?.textContent).not.toContain("fr");
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await settle();
    expect(allById("tab-channel")[1]?.textContent).toContain("fr");
    expect(field("variant-locale")).toBe(input);
    expect(document.activeElement).toBe(input);
  });

  it("follows the tab when the language of a variant is changed", async () => {
    await open("en", apart(), undefined, APART);
    await tab(1);
    typeInto(field("variant-locale"), "FR-ca");
    await commit("variant-locale");
    expect(field("variant-locale").value).toBe("fr-CA");
    expect(allById("tab-channel")[1]?.textContent).toContain("fr-CA");
  });
});

describe("the language fields show an example", () => {
  it("names a language tag in both fields before anything is typed", async () => {
    await open("en", [target(1, "en")], undefined, [variantRow(CH.short, "English words", { locale: "en" })]);
    await tab(0);
    expect(["variant-locale", "add-language-input"].map((id) => field(id).placeholder)).toEqual([
      "en-GB",
      "ar",
    ]);
  });
});
