import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  channelPage,
  channelRow,
  click,
  closeApp,
  json,
  openApp,
  press,
  refusal,
  roleOf,
  settle,
} from "../../../test/support/app";
import {
  allById,
  byId,
  type Call,
  CH,
  CHANNELS,
  type ComposerApi,
  callsOf,
  detailOf,
  field,
  POST,
  PROVIDER_LIST,
  stubComposerApi,
  typeInto,
  VERSION_1,
  VERSION_2,
  VERSION_3,
  variantRow,
} from "../../../test/support/composer-api";
// The panel is loaded when first opened; loading it here keeps each test about what it shows.
import "./assistant/panel";

// The writing assistant of the composer: what it costs, what it sends, and that nothing changes the post by itself.

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  closeApp();
});

const after = async (ms = 0) => {
  for (let at = 0; at < 3; at += 1) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(at === 0 ? ms : 0);
    });
  }
};

const ESTIMATE = {
  each: 12_345,
  fitted: 30_000,
  provider: "openai",
  model: "model-one",
  key_source: "workspace",
};
const answerOf = (change: Record<string, unknown> = {}) => ({
  id: "0190a000-0000-7000-8000-00000000d001",
  text: "Better words",
  state: "complete",
  new_links: [],
  banned_words: [],
  ...change,
});

type Reply = (call: Call) => Response | Promise<Response>;
interface Setup {
  estimate?: Reply;
  run?: Reply;
  accept?: Reply;
  /** Any other call of the composer. */
  other?: (call: Call) => Response | undefined;
  variants?: ReturnType<typeof variantRow>[];
  role?: string;
  writing?: boolean;
  locale?: "en" | "ar";
  api?: ComposerApi;
}

async function open(setup: Setup = {}) {
  const stub = stubComposerApi({
    ...setup.api,
    workspaces: roleOf(setup.role ?? "owner", setup.writing ?? true),
    answer: (call: Call) => {
      if (call.path === "ai/writing/estimate")
        return (setup.estimate ?? (() => json({ data: ESTIMATE })))(call);
      if (call.path === "ai/writing/run") return (setup.run ?? (() => json({ data: answerOf() })))(call);
      if (call.path.endsWith("/accept")) {
        return (setup.accept ?? (() => new Response(null, { status: 204 })))(call);
      }
      if (call.method === "GET" && call.path === `posts/${POST}`) {
        return detailOf(setup.variants ?? [variantRow(CH.short, "Short words")]);
      }
      if (call.method === "PATCH") return json({ data: { id: POST, version_id: VERSION_2 } });
      return setup.other?.(call);
    },
  });
  const opened = await openApp(`/w/w1/posts/${POST}/edit`, setup.locale ?? "en");
  await settle();
  await after();
  return { stub, ...opened };
}
type Stub = Awaited<ReturnType<typeof open>>["stub"];

const push = async (id: string, at = 0) => {
  await click(allById(id)[at] as HTMLElement);
  await after();
};
const openPanel = () => push("ai-open");
const panel = () => byId("ai-panel");
const said = (id: string) => (byId(id)?.textContent ?? "").replaceAll(/\p{Bidi_Control}/gu, "");
const bodies = (stub: Stub, part: string) =>
  callsOf(stub, "POST", part).map((call) => call.body as Record<string, unknown>);
const runs = (stub: Stub) => bodies(stub, "/ai/writing/run");
// What the autosave sent last: the composer's text and marks as the server would get them.
const saved = async (stub: Stub) => {
  await after(2500);
  const last = callsOf(stub, "PATCH", `/posts/${POST}`).at(-1)?.body as
    | { draft: { variants: { text: string; parts: unknown[]; ai_assisted?: unknown }[] } }
    | undefined;
  return last?.draft.variants;
};
const later = () => {
  let release: (answer: Response) => void = () => undefined;
  const answer = new Promise<Response>((resolve) => {
    release = resolve;
  });
  return { answer, release: (data: unknown = answerOf()) => release(json({ data })) };
};

describe("before anything runs", () => {
  it("says the model, whose key and the most it can cost, and offers each action", async () => {
    const { stub } = await open();
    expect(panel()).toBeNull();
    expect(bodies(stub, "/ai/writing/estimate")).toEqual([]);
    await openPanel();
    expect(said("ai-cost")).toContain("model-one, with this workspace's key");
    expect(said("ai-cost")).toContain("Up to $0.02 each time");
    const actions = [...document.querySelectorAll('[data-testid^="ai-action-"]')];
    expect(actions.map((one) => one.textContent)).toEqual([
      "Rewrite",
      "More formal",
      "More casual",
      "Shorten to fit",
      "Translate to Arabic",
      "Translate to English",
      "Fit each channel",
    ]);
    expect(said("ai-cost-channels")).toBe("Up to $0.03 for 1 channel");
    // Asked once, of the text and its channels: which action costs most is the server's to know.
    expect(bodies(stub, "/ai/writing/estimate")).toEqual([{ text: "Short words", channel_ids: [CH.short] }]);
    expect(runs(stub)).toEqual([]);
  });

  it("offers no action until the cost and key are known", async () => {
    const held = later();
    // Two figures are read, the text's and the fitted one's; each needs an answer of its own.
    await open({ estimate: () => held.answer.then((answer) => answer.clone()) });
    await openPanel();
    expect(allById("ai-action-rewrite")).toEqual([]);
    held.release(ESTIMATE);
    await after();
    expect(allById("ai-action-rewrite")).toHaveLength(1);
  });
});

describe("the figure that is shown", () => {
  it("asks again a second after typing stops, not on each key, and drops a late old answer", async () => {
    const first = later();
    let asked = 0;
    const { stub } = await open({
      estimate: (call) => {
        const { text } = call.body as { text: string };
        if (++asked === 2) return first.answer;
        return json({ data: { ...ESTIMATE, model: text.replace("Words ", "model-") } });
      },
    });
    await openPanel();
    const count = () => bodies(stub, "/ai/writing/estimate").length;
    expect(count()).toBe(1);
    for (const text of ["W", "Words", "Words a"]) {
      typeInto(field("composer-base"), text);
      await after(300);
    }
    expect(count()).toBe(1);
    await after(1000);
    expect(count()).toBe(2);
    typeInto(field("composer-base"), "Words b");
    await after(1000);
    expect(said("ai-cost")).toContain("model-b");
    first.release({ ...ESTIMATE, model: "model-old" });
    await after();
    expect(said("ai-cost")).toContain("model-b");
  });
});

describe("the actions in the sheet", () => {
  // Seven full rows pushed the suggestion out of sight on a phone.
  it("stand side by side and wrap, each with its own line under it", async () => {
    await open();
    await openPanel();
    const row = byId("ai-actions");
    expect(row?.className).toContain("flex-wrap");
    expect(row?.className).not.toContain("flex-col");
    for (const action of document.querySelectorAll('[data-testid^="ai-action-"]')) {
      expect(action.parentElement?.parentElement).toBe(row);
    }
    expect(byId("ai-cost-channels")?.parentElement?.parentElement).toBe(row);
  });
});

describe("instead of the actions", () => {
  it("says that the text is too long instead of the actions", async () => {
    const tooLong = () => refusal("unprocessable_content", 422, { reason: "ai_text_too_long" });
    await open({ estimate: tooLong });
    await openPanel();
    expect(said("ai-too-long")).toBe("This text is too long for the assistant.");
    expect(allById("ai-action-rewrite")).toEqual([]);
  });

  it.each([
    { reason: "ai_no_key", words: "No AI key serves the chosen provider." },
    { reason: "ai_not_chosen", words: "No provider and model are chosen for this request." },
    { reason: "ai_off", words: "AI is off in this workspace." },
  ])("shows the refusal of $reason instead of the actions", async ({ reason, words }) => {
    await open({ estimate: () => refusal("conflict", 409, { reason }) });
    await openPanel();
    expect(said("ai-blocked")).toContain(words);
    expect(allById("ai-action-rewrite")).toEqual([]);
    expect(byId("ai-settings-link")?.getAttribute("href")).toBe("/w/w1/settings/agents");
  });

  it("reads the figure again with Try again, and brings the actions back once nothing stands", async () => {
    let asked = 0;
    const off = () => refusal("conflict", 409, { reason: "ai_off" });
    await open({ estimate: () => (asked++ === 0 ? off() : json({ data: ESTIMATE })) });
    await openPanel();
    await push("ai-blocked-retry");
    expect(byId("ai-blocked")).toBeNull();
    expect(allById("ai-action-rewrite")).toHaveLength(1);
  });

  it("tells a person who does not manage settings to ask someone who does", async () => {
    await open({ role: "editor", estimate: () => refusal("conflict", 409, { reason: "ai_no_key" }) });
    await openPanel();
    expect(said("ai-ask-manager")).toBe("Ask someone who manages settings.");
    expect(byId("ai-settings-link")).toBeNull();
  });

  it.each([
    { title: "the feature is off", setup: { writing: false } },
    { title: "the person may not edit", setup: { role: "viewer" } },
  ])("shows no button where $title", async ({ setup }) => {
    await open(setup);
    expect(allById("ai-open")).toEqual([]);
  });

  it("shows no button beside an empty text", async () => {
    await open();
    typeInto(field("composer-base"), "  ");
    await after();
    expect(allById("ai-open")).toEqual([]);
  });
});

describe("offline, in Arabic and by keyboard", () => {
  it("makes the actions unavailable while the browser is offline, with the composer's sentence", async () => {
    await open();
    await openPanel();
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    act(() => {
      window.dispatchEvent(new Event("offline"));
    });
    await after();
    expect(byId("ai-action-rewrite")?.getAttribute("aria-disabled")).toBe("true");
    expect(panel()?.textContent).toContain("You are offline. This needs the server.");
  });

  it("speaks Arabic", async () => {
    await open({ locale: "ar" });
    await openPanel();
    expect(panel()?.textContent).toContain("مساعد الكتابة");
    expect(said("ai-cost")).toContain("model-one، بمفتاح مساحة العمل هذه");
    expect(byId("ai-action-rewrite")?.textContent).toBe("إعادة الصياغة");
  });

  it("returns the focus to its button on Escape and on Close", async () => {
    await open();
    const opener = allById("ai-open")[0] as HTMLElement;
    for (const leave of ["Escape", "Close"]) {
      await openPanel();
      expect(panel()?.contains(document.activeElement)).toBe(true);
      if (leave === "Escape") await act(async () => press(document.activeElement as Element, "Escape"));
      else await push("ai-close");
      expect(panel()).toBeNull();
      expect(document.activeElement).toBe(opener);
    }
  });

  it("keeps the focus where a pressed button goes away, so Escape still closes it", async () => {
    await open();
    await openPanel();
    for (const gone of ["ai-discard", "ai-use", "ai-undo"]) {
      if (gone !== "ai-undo") await push("ai-action-rewrite");
      (byId(gone) as HTMLElement).focus();
      await push(gone);
      expect(byId(gone)).toBeNull();
      expect(panel()?.contains(document.activeElement)).toBe(true);
    }
    await act(async () => press(document.activeElement as Element, "Escape"));
    expect(panel()).toBeNull();
  });
});

describe("the suggestion", () => {
  it("is a box of its own, and the post changes only on Use this text", async () => {
    const { stub } = await open();
    await openPanel();
    await push("ai-action-rewrite");
    const suggestion = field("ai-suggestion");
    // Said politely, in a region that was there before the words came.
    expect(panel()?.querySelector('[role="status"]')?.closest("[data-testid]")).not.toBeNull();
    expect(panel()?.textContent).toContain("The suggested text is ready.");
    expect(suggestion.value).toBe("Better words");
    expect(suggestion.dir).toBe("auto");
    expect(field("composer-base").value).toBe("Short words");
    expect(await saved(stub)).toBeUndefined();
    await push("ai-discard");
    expect(allById("ai-suggestion")).toEqual([]);
    expect(field("composer-base").value).toBe("Short words");
  });

  it("puts the text and its answer's id into the post for every channel that takes it", async () => {
    const two = [variantRow(CH.short, "Short words"), variantRow(CH.thread, "Short words")];
    const { stub } = await open({ variants: two });
    await openPanel();
    await push("ai-action-rewrite");
    await push("ai-use");
    expect(bodies(stub, "/accept")).toHaveLength(1);
    expect(field("composer-base").value).toBe("Better words");
    expect(panel()?.textContent).toContain("Text replaced.");
    const marked = { generation_ids: [answerOf().id] };
    expect(await saved(stub)).toEqual([
      expect.objectContaining({ text: "Better words", ai_assisted: marked }),
      expect.objectContaining({ text: "Better words", ai_assisted: marked }),
    ]);
  });

  it("is used with the same id after the person edited it", async () => {
    const { stub } = await open();
    await openPanel();
    await push("ai-action-rewrite");
    typeInto(field("ai-suggestion"), "Better words, mine");
    await push("ai-use");
    expect(await saved(stub)).toEqual([
      expect.objectContaining({
        text: "Better words, mine",
        ai_assisted: { generation_ids: [answerOf().id] },
      }),
    ]);
  });
});

describe("using a suggestion, and taking it back", () => {
  it("changes nothing where the answer could not be marked as used", async () => {
    const { stub } = await open({ accept: () => refusal("internal", 500) });
    await openPanel();
    await push("ai-action-rewrite");
    await push("ai-use");
    expect(panel()?.textContent).toContain("We could not save this");
    expect(field("composer-base").value).toBe("Short words");
    expect(await saved(stub)).toBeUndefined();
    expect(field("ai-suggestion").value).toBe("Better words");
  });

  it("is taken back by Undo, the text and the ids as they were", async () => {
    const earlier = { level: "some", generation_ids: ["0190a000-0000-7000-8000-00000000d000"] };
    const rows = [
      variantRow(CH.short, "Short words", { ai_assisted: earlier }),
      variantRow(CH.thread, "Short words"),
    ];
    const { stub } = await open({ variants: rows });
    await openPanel();
    await push("ai-action-rewrite");
    await push("ai-use");
    await saved(stub);
    await push("ai-undo");
    expect(field("composer-base").value).toBe("Short words");
    const back = (await saved(stub)) ?? [];
    expect(back.map((one) => [one.text, one.ai_assisted])).toEqual([
      ["Short words", { generation_ids: earlier.generation_ids }],
      // Named and empty: a field left out would have the server keep the ids the save before stored.
      ["Short words", { generation_ids: [] }],
    ]);
  });

  it("keeps Undo only until the text is edited", async () => {
    await open();
    await openPanel();
    await push("ai-action-rewrite");
    await push("ai-use");
    typeInto(field("composer-base"), "Better words!");
    await after();
    typeInto(field("composer-base"), "Better words");
    await after();
    expect(allById("ai-undo")).toEqual([]);
  });
});

describe("what a suggestion warns of", () => {
  it("shows what to know before it can reach the post, the links as plain text", async () => {
    const link = "https://example.com/new-page";
    const data = answerOf({
      text: `A much longer text than the channel takes ${link}`,
      state: "cut",
      new_links: [link],
      banned_words: ["cheap", "free"],
    });
    await open({ run: () => json({ data }) });
    await openPanel();
    await push("ai-action-rewrite");
    typeInto(field("composer-base"), "Other words");
    await after();
    expect(said("ai-new-links")).toContain("This text adds links that were not in yours:");
    expect(said("ai-new-links")).toContain(link);
    expect(panel()?.querySelector(`a[href="${link}"]`)).toBeNull();
    expect(said("ai-banned")).toContain("cheap, free");
    expect(said("ai-over")).toMatch(/^\d+ characters over the limit for Short One\.$/);
    expect(said("ai-cut")).toBe("The answer stopped before its end.");
    expect(said("ai-changed")).toBe("Your text changed after this suggestion was made.");
  });

  it("says which channel sets the length to shorten to, and why it is unavailable when the text fits", async () => {
    await open({ variants: [variantRow(CH.short, "Short words")] });
    await openPanel();
    expect(byId("ai-action-shorten")?.getAttribute("aria-disabled")).toBe("true");
    expect(panel()?.textContent).toContain("The text already fits every selected channel.");
    typeInto(field("composer-base"), "Far too long for a channel that takes twenty");
    await after(1000);
    expect(byId("ai-action-shorten")?.getAttribute("aria-disabled")).toBeNull();
    expect(said("ai-shorten-to")).toBe("To 20 characters, for Short One");
  });
});

const lostOnTheWay = () => Promise.reject(new TypeError("Failed to fetch"));

describe("a request that fails", () => {
  // The answer of each try in turn, and whether the second one is the same request.
  it.each([
    {
      title: "the answer was lost on the way",
      fail: lostOnTheWay,
      words: "it is not counted twice",
      same: true,
    },
    {
      title: "it is still running",
      fail: () => refusal("conflict", 409, { reason: "ai_still_running" }),
      words: "Your request is still running. Try again in a moment.",
      same: true,
    },
    {
      title: "the answer is gone for good",
      fail: () => refusal("conflict", 409, { reason: "ai_answer_lost" }),
      words: "The answer was lost, and the request was counted.",
      same: false,
    },
    {
      title: "the provider did not answer",
      fail: () => refusal("service_unavailable", 503, { reason: "ai_no_answer" }),
      words: "OpenAI did not answer. Nothing in your post changed.",
      same: false,
    },
    {
      title: "the key was refused",
      fail: () => refusal("conflict", 409, { reason: "ai_key_refused" }),
      words: "OpenAI refused the key. Nothing in your post changed.",
      same: false,
    },
  ])("says when $title, and the next try is the same request: $same", async ({ fail, words, same }) => {
    let tried = 0;
    const { stub } = await open({
      run: () => (tried++ === 0 ? fail() : json({ data: answerOf() })),
    });
    await openPanel();
    await push("ai-action-rewrite");
    expect(said("ai-failure")).toContain(words);
    expect(byId("ai-failure")?.getAttribute("role")).toBe("alert");
    // Only a refused key leads to the settings.
    expect(byId("ai-settings-link") !== null).toBe(words.includes("refused the key"));
    // The post is edited meanwhile: a repeat still sends what was sent.
    typeInto(field("composer-base"), "Short words");
    await after();
    await push(same ? "ai-retry" : "ai-action-rewrite");
    const [first, second] = runs(stub);
    if (same) expect(second).toEqual(first);
    else expect(second?.request_id).not.toBe(first?.request_id);
    expect(field("ai-suggestion").value).toBe("Better words");
  });
});

describe("the figure a run names", () => {
  it("is the one on the screen, rounded up as it is shown, for the text and for each fitted post", async () => {
    const { stub } = await open({
      variants: TWO,
      estimate: () => json({ data: { ...ESTIMATE, fitted: 30_001 } }),
    });
    await openPanel();
    await push("ai-action-rewrite");
    await push("ai-action-adapt");
    expect(runs(stub).map((one) => one.max_cost)).toEqual([20_000, 40_000, 40_000]);
  });

  it("is refused where the cost has risen: the price is read again, and Try again names the new one", async () => {
    let priced = 0;
    let tried = 0;
    const { stub } = await open({
      estimate: () => json({ data: { ...ESTIMATE, each: priced++ === 0 ? 12_345 : 25_000 } }),
      run: () =>
        tried++ === 0 ? refusal("conflict", 409, { reason: "ai_price_changed" }) : json({ data: answerOf() }),
    });
    await openPanel();
    await push("ai-action-rewrite");
    expect(said("ai-failure")).toBe(
      "The cost has changed, so nothing was sent. Check the new figure above, then try again.",
    );
    expect(said("ai-cost")).toContain("Up to $0.03 each time");
    expect(bodies(stub, "/ai/writing/estimate")).toHaveLength(2);
    await push("ai-retry");
    const [first, again] = runs(stub);
    expect([first?.max_cost, again?.max_cost]).toEqual([20_000, 30_000]);
    expect(again?.request_id).toBe(first?.request_id);
    expect(field("ai-suggestion").value).toBe("Better words");
  });
});

describe("the request that is repeated", () => {
  it("repeats what was sent, not what the text reads by then", async () => {
    let tried = 0;
    const { stub } = await open({
      run: () => (tried++ === 0 ? lostOnTheWay() : json({ data: answerOf() })),
    });
    await openPanel();
    await push("ai-action-rewrite");
    typeInto(field("composer-base"), "New words");
    await after();
    await push("ai-retry");
    expect(runs(stub)[1]).toEqual(runs(stub)[0]);
    expect(runs(stub)[1]?.text).toBe("Short words");
  });

  it("is the same one where its action is pressed again on the same words, and a new one on other words", async () => {
    const { stub } = await open({ run: () => lostOnTheWay() });
    await openPanel();
    await push("ai-action-rewrite");
    await push("ai-action-rewrite");
    typeInto(field("composer-base"), "New words");
    await after();
    await push("ai-action-rewrite");
    const [first, again, other] = runs(stub);
    expect(again).toEqual(first);
    expect(other?.request_id).not.toBe(first?.request_id);
  });
});

describe("a refusal and a request that waits", () => {
  it.each(["ai_busy", "ai_credit_cap_reached"])(
    "shows the refusal of %s instead of the actions, and counts a later press as new",
    async (reason) => {
      let tried = 0;
      const { stub } = await open({
        run: () => (tried++ === 0 ? refusal("conflict", 409, { reason }) : json({ data: answerOf() })),
      });
      await openPanel();
      await push("ai-action-rewrite");
      expect(byId("ai-blocked")).not.toBeNull();
      expect(allById("ai-action-rewrite")).toEqual([]);
      const asked = bodies(stub, "/ai/writing/estimate").length;
      await push("ai-blocked-retry");
      expect(bodies(stub, "/ai/writing/estimate")).toHaveLength(asked + 1);
      expect(byId("ai-blocked")).toBeNull();
      await push("ai-action-rewrite");
      expect(runs(stub)[1]?.request_id).not.toBe(runs(stub)[0]?.request_id);
    },
  );

  it("leaves the post editable and says closing does not stop it", async () => {
    const held = later();
    const { stub } = await open({ run: () => held.answer });
    await openPanel();
    await push("ai-action-rewrite");
    expect(byId("ai-action-rewrite")?.getAttribute("aria-busy")).toBe("true");
    expect(said("ai-running")).toBe("Closing this does not stop the request. It still counts.");
    expect(field("composer-base").readOnly).toBe(false);
    await push("ai-close");
    typeInto(field("composer-base"), "Typed while waiting");
    held.release();
    await after();
    expect(field("composer-base").value).toBe("Typed while waiting");
    await openPanel();
    expect(field("ai-suggestion").value).toBe("Better words");
    expect(said("ai-changed")).not.toBe("");
    expect(runs(stub)).toHaveLength(1);
  });
});

describe("an answer goes to the text it was asked for", () => {
  it("never shows an answer under another text than the one asked for", async () => {
    const held = later();
    await open({ run: () => held.answer });
    await openPanel();
    await push("ai-action-rewrite");
    await push("tab-channel");
    await push("ai-open");
    held.release();
    await after();
    expect(allById("ai-suggestion")).toEqual([]);
    await push("tab-all");
    await push("ai-open");
    expect(field("ai-suggestion").value).toBe("Better words");
  });

  it("is dropped where the thread part it was asked for has moved", async () => {
    const parts = [
      { kind: "thread_reply", text: "First part" },
      { kind: "thread_reply", text: "Second part" },
    ];
    const held = later();
    await open({ variants: [variantRow(CH.thread, "Short words", { parts })], run: () => held.answer });
    await push("tab-channel");
    // The buttons of the channel's text, then of each part.
    await push("ai-open", 1);
    await push("ai-action-rewrite");
    await push("part-down");
    held.release();
    await after();
    expect(allById("ai-suggestion")).toEqual([]);
    expect(allById("part-text").map((one) => (one as HTMLTextAreaElement).value)).toEqual([
      "Second part",
      "First part",
    ]);
  });

  it("writes into the part it was asked for", async () => {
    const parts = [
      { kind: "thread_reply", text: "First part" },
      { kind: "thread_reply", text: "Second part" },
    ];
    const { stub } = await open({ variants: [variantRow(CH.thread, "Short words", { parts })] });
    await push("tab-channel");
    await push("ai-open", 2);
    await push("ai-action-rewrite");
    expect(runs(stub)[0]).toMatchObject({ text: "Second part", channel_ids: [CH.thread] });
    await push("ai-use");
    expect(await saved(stub)).toEqual([
      expect.objectContaining({
        text: "Short words",
        parts: [
          { kind: "thread_reply", text: "First part" },
          { kind: "thread_reply", text: "Better words" },
        ],
        ai_assisted: { generation_ids: [answerOf().id] },
      }),
    ]);
  });
});

const THREAD = [
  { kind: "thread_reply", text: "First part" },
  { kind: "thread_reply", text: "Second part" },
];
const thread = (parts = THREAD) => [variantRow(CH.thread, "Short words", { parts })];
const partField = (at: number) => allById("part-text")[at] as HTMLTextAreaElement;

// The assistant is asked for one part and the thread is changed before the answer comes.
async function askedForPart(at: number, meanwhile: () => Promise<void>) {
  const held = later();
  const opened = await open({ variants: thread(), run: () => held.answer });
  await push("tab-channel");
  // The buttons of the channel's text, then of each part.
  await push("ai-open", at + 1);
  await push("ai-action-rewrite");
  await meanwhile();
  await after();
  held.release();
  await after();
  return opened;
}

describe("a part keeps what it asked for", () => {
  it.each([
    {
      title: "another part is edited",
      meanwhile: async () => typeInto(partField(0), "First, again"),
      parts: ["First, again", "Better words"],
    },
    {
      title: "a part is added after it",
      meanwhile: () => push("part-add"),
      parts: ["First part", "Better words", ""],
    },
  ])("where $title, and the answer lands in its own part", async ({ meanwhile, parts }) => {
    await askedForPart(1, meanwhile);
    expect(field("ai-suggestion").value).toBe("Better words");
    await push("ai-use");
    expect([0, 1, 2].flatMap((at) => (partField(at) ? [partField(at).value] : []))).toEqual(parts);
  });

  it("loses it where a part is removed, though its own words stand", async () => {
    await askedForPart(0, () => push("part-delete", 1));
    expect(allById("ai-suggestion")).toEqual([]);
    expect(partField(0).value).toBe("First part");
  });
});

describe("parts replaced as a whole", () => {
  it("lose what was asked for them, where a version brought back differs in one part only", async () => {
    const version = { id: VERSION_1, version_no: 1, kind: "autosave", created_by: "u1" };
    const row = { ...version, created_at: "2026-11-28T10:00:00.000Z" };
    const older = thread([{ kind: "thread_reply", text: "First part, as it was" }, THREAD[1] as never]);
    const held = later();
    await open({
      variants: thread(),
      run: () => held.answer,
      other: (call) => {
        if (call.path === `posts/${POST}/versions`) {
          return json({ data: [row], meta: { next_cursor: null } });
        }
        if (call.path === `posts/${POST}/versions/${VERSION_1}`) {
          return json({ data: { ...row, draft: { variants: older } } });
        }
        if (call.path.endsWith("/restore")) {
          return json({ data: { id: POST, version_id: VERSION_3, pending_changes: [] } }, 201);
        }
        return undefined;
      },
    });
    await push("tab-channel");
    await push("ai-open", 2);
    await push("ai-action-rewrite");
    await push("versions-open");
    await push("version-restore");
    await after();
    expect(partField(0).value).toBe("First part, as it was");
    held.release();
    await after();
    expect(allById("ai-suggestion")).toEqual([]);
  });
});

const TWO = [variantRow(CH.short, "Short words"), variantRow(CH.thread, "Short words")];
const nth = (at: number) => `0190a000-0000-7000-8000-00000000d10${at}`;

describe("Fit each channel", () => {
  it("asks for one channel after another, each under its name, and the next one waits", async () => {
    const first = later();
    let asked = 0;
    const second = () => json({ data: answerOf({ id: nth(2), text: "Long fit" }) });
    const { stub } = await open({ variants: TWO, run: () => (asked++ === 0 ? first.answer : second()) });
    await openPanel();
    expect(said("ai-cost-channels")).toBe("Up to $0.06 for 2 channels");
    await push("ai-action-adapt");
    expect(runs(stub)).toHaveLength(1);
    expect(allById("ai-waiting")).toHaveLength(2);
    first.release(answerOf({ id: nth(1), text: "Short fit" }));
    await after();
    expect(runs(stub).map((one) => [one.action, one.channel_ids])).toEqual([
      ["adapt", [CH.short]],
      ["adapt", [CH.thread]],
    ]);
    expect(runs(stub)[0]?.request_id).not.toBe(runs(stub)[1]?.request_id);
    const names = allById("ai-item").map((one) => one.querySelector("h3")?.textContent);
    expect(names).toEqual(["Short One", "Thread One"]);
    const texts = allById("ai-suggestion").map((one) => (one as HTMLTextAreaElement).value);
    expect(texts).toEqual(["Short fit", "Long fit"]);
  });

  it("leaves the others where one fails, and tries that one again", async () => {
    let asked = 0;
    const none = () => refusal("service_unavailable", 503, { reason: "ai_no_answer" });
    const { stub } = await open({
      variants: TWO,
      run: () => (asked++ === 0 ? none() : json({ data: answerOf({ id: nth(asked) }) })),
    });
    await openPanel();
    await push("ai-action-adapt");
    expect(allById("ai-failure")).toHaveLength(1);
    expect(allById("ai-suggestion")).toHaveLength(1);
    await push("ai-retry");
    expect(allById("ai-suggestion")).toHaveLength(2);
    expect(runs(stub)[2]?.channel_ids).toEqual([CH.short]);
  });
});

describe("using a fitted post", () => {
  it("makes the used post that channel's own text, and Undo gives the shared one back", async () => {
    let asked = 0;
    const { stub } = await open({
      variants: TWO,
      run: () => json({ data: answerOf({ id: nth(++asked), text: `Fit ${asked}` }) }),
    });
    const sent = async () => (await saved(stub))?.map((one) => [one.text, one.ai_assisted]);
    await openPanel();
    await push("ai-action-adapt");
    await push("ai-use");
    expect(field("composer-base").value).toBe("Short words");
    expect(await sent()).toEqual([
      ["Fit 1", { generation_ids: [nth(1)] }],
      ["Short words", undefined],
    ]);
    expect(allById("ai-suggestion")).toHaveLength(1);
    await push("ai-undo");
    expect(await sent()).toEqual([
      ["Short words", { generation_ids: [] }],
      ["Short words", undefined],
    ]);
  });
});

// Each answer has its own id and words.
const numbered = () => {
  let asked = 0;
  return () => json({ data: answerOf({ id: nth(++asked), text: `Fit ${asked}` }) });
};
const askAndUse = async (at: number) => {
  await push("ai-open", at);
  await push("ai-action-rewrite");
  await push("ai-use");
};

describe("an Undo takes back one use and nothing that came after", () => {
  it("leaves a thread part added after a channel's text was used", async () => {
    await open({ variants: thread() });
    await push("tab-channel");
    await askAndUse(0);
    await push("part-add");
    typeInto(partField(2), "Third part");
    await after();
    await push("ai-undo");
    expect(field("composer-variant-text").value).toBe("Short words");
    expect(partField(2)?.value).toBe("Third part");
  });

  it("leaves the text and the mark of an answer used later in another part", async () => {
    const { stub } = await open({ variants: thread(), run: numbered() });
    await push("tab-channel");
    await askAndUse(1);
    await askAndUse(2);
    await push("ai-open", 1);
    await push("ai-undo");
    expect([partField(0).value, partField(1).value]).toEqual(["First part", "Fit 2"]);
    expect((await saved(stub))?.[0]?.ai_assisted).toEqual({ generation_ids: [nth(2)] });
  });

  it("leaves a channel's fitted post when the shared text's use is taken back", async () => {
    const { stub } = await open({ variants: TWO, run: numbered() });
    await openPanel();
    await push("ai-action-rewrite");
    await push("ai-use");
    await after(1000);
    await push("ai-action-adapt");
    await push("ai-use");
    await push("ai-undo");
    expect(field("composer-base").value).toBe("Short words");
    const [short, other] = (await saved(stub)) ?? [];
    expect([short?.text, other?.text]).toEqual(["Fit 2", "Short words"]);
    expect(short?.ai_assisted).toEqual({ generation_ids: expect.arrayContaining([nth(2)]) });
    expect(other?.ai_assisted).toEqual({ generation_ids: [] });
  });
});

const signed = () =>
  CHANNELS.map((one) => (one.id === CH.short ? { ...one, default_signature: "- Acme" } : one));
const SIGNED = {
  variants: [variantRow(CH.short, "Short words\n\n- Acme"), variantRow(CH.thread, "Short words")],
  api: { channelList: () => channelPage(signed(), null, []) },
};

describe("a channel with a signature", () => {
  it("keeps it on a fitted post, which is counted with it", async () => {
    // Fourteen characters fit in the channel's twenty; with the signature they do not.
    const { stub } = await open({
      ...SIGNED,
      run: () => json({ data: answerOf({ text: "Fit words here" }) }),
    });
    await openPanel();
    await push("ai-action-adapt");
    expect(said("ai-over")).toBe("2 characters over the limit for Short One.");
    await push("ai-use");
    expect((await saved(stub))?.[0]?.text).toBe("Fit words here\n\n- Acme");
  });

  it("is counted before the text is said to fit", async () => {
    await open(SIGNED);
    typeInto(field("composer-base"), "Fourteen chars");
    await after();
    await openPanel();
    expect(byId("ai-action-shorten")?.getAttribute("aria-disabled")).toBeNull();
  });
});

describe("an answer paid for stays until it is used or discarded", () => {
  const three = [TWO[0], variantRow(CH.weighted, "Short words"), TWO[1]] as typeof TWO;

  it("under the answers of another action, each set told apart by its action", async () => {
    await open({ variants: three, run: numbered() });
    await openPanel();
    await push("ai-action-adapt");
    await push("ai-action-rewrite");
    expect(allById("ai-suggestion")).toHaveLength(4);
    const kinds = allById("ai-kind").map((one) => one.textContent);
    expect(kinds).toEqual(["Rewrite", ...Array(3).fill("Fit each channel")]);
  });

  it("and a lost one is asked again with its id after another action", async () => {
    const { stub } = await open({ run: () => lostOnTheWay() });
    await openPanel();
    await push("ai-action-rewrite");
    await push("ai-action-formal");
    await push("ai-action-rewrite");
    const [first, , again] = runs(stub);
    expect(again?.request_id).toBe(first?.request_id);
    expect(allById("ai-item")).toHaveLength(2);
  });
});

describe("a fitted post goes only into the texts it was asked for", () => {
  it("leaves the channel's other language, though the asked text has got words of its own", async () => {
    const variants = [variantRow(CH.short, "Short words"), variantRow(CH.short, "كلمات", { locale: "ar" })];
    const { stub } = await open({ variants });
    await openPanel();
    await push("ai-action-adapt");
    await push("tab-channel");
    typeInto(field("composer-variant-text"), "Mine now");
    await after();
    await push("ai-use");
    expect((await saved(stub))?.map((one) => one.text)).toEqual(["Better words", "كلمات"]);
  });
});

describe("what is said after a use, and what is not offered", () => {
  it("says the text was replaced in a region that was there before", async () => {
    await open();
    await openPanel();
    await push("ai-action-rewrite");
    const regions = [...(panel() as HTMLElement).querySelectorAll('[role="status"]')];
    await push("ai-use");
    expect(regions.map((one) => one.textContent)).toContain("Text replaced.");
  });

  it("offers no shortening where no channel states a length", async () => {
    const id = "0190a000-0000-7000-8000-0000000000d6";
    const channel = channelRow({ id, provider_id: "open_net", display_name: "Open One", actions: [] });
    const provider = { ...PROVIDER_LIST[0], id: "open_net", display_name: "Open Net", limits: {} };
    await open({
      variants: [variantRow(id, "Short words")],
      api: {
        channelList: () => channelPage([...CHANNELS, channel], null, []),
        providers: () => json({ data: [...PROVIDER_LIST, provider] }),
      },
    });
    await openPanel();
    expect(allById("ai-action-rewrite")).toHaveLength(1);
    expect(allById("ai-action-shorten")).toEqual([]);
  });
});

const EARLIER = "0190a000-0000-7000-8000-00000000d000";
const stored = (level: "full" | "some") => [
  variantRow(CH.short, "Short words", { ai_assisted: { level, generation_ids: [EARLIER] } }),
];
const marks = () => allById("ai-mark").map((one) => one.textContent);

describe("the mark of what AI wrote", () => {
  it("says written by AI for a used text as it came, and with AI help once it is edited", async () => {
    await open();
    expect(marks()).toEqual([]);
    await openPanel();
    await push("ai-action-rewrite");
    await push("ai-use");
    expect(marks()).toEqual(["Written by AI"]);
    typeInto(field("composer-base"), "Better words!");
    await after();
    expect(marks()).toEqual(["Written with AI help"]);
  });

  it("says with AI help for a suggestion the person edited before using it", async () => {
    await open();
    await openPanel();
    await push("ai-action-rewrite");
    typeInto(field("ai-suggestion"), "Better words, mine");
    await push("ai-use");
    expect(marks()).toEqual(["Written with AI help"]);
  });

  it.each([
    { level: "full" as const, words: "Written by AI" },
    { level: "some" as const, words: "Written with AI help" },
  ])("shows a saved post's level $level", async ({ level, words }) => {
    await open({ variants: stored(level) });
    expect(marks()).toEqual([words]);
  });
});

describe("taking the mark off", () => {
  it("takes the shared text's ids off a follower, and leaves the id of its thread part", async () => {
    const { stub } = await open({ variants: thread(), run: numbered() });
    await askAndUse(0);
    await push("tab-channel");
    await askAndUse(1);
    await push("tab-all");
    await push("ai-mark-remove");
    expect((await saved(stub))?.[0]?.ai_assisted).toEqual({ generation_ids: [nth(2)] });
  });

  it("sends an empty list with Remove the mark, and the mark comes back with the next use", async () => {
    const { stub } = await open({ variants: stored("full") });
    expect(panel()).toBeNull();
    expect(document.body.textContent).toContain("Do this only when the text is your own again.");
    await push("ai-mark-remove");
    expect(marks()).toEqual([]);
    expect(document.activeElement).toBe(field("composer-base"));
    expect((await saved(stub))?.map((one) => one.ai_assisted)).toEqual([{ generation_ids: [] }]);
    await openPanel();
    await push("ai-action-rewrite");
    await push("ai-use");
    expect(marks()).toEqual(["Written by AI"]);
  });

  it("takes one channel's own mark off and leaves the other's", async () => {
    const { stub } = await open({ variants: [...stored("full"), variantRow(CH.thread, "Other words")] });
    await push("tab-channel");
    await push("ai-mark-remove");
    const left = (await saved(stub))?.map((one) => one.ai_assisted);
    expect(left).toEqual([{ generation_ids: [] }, undefined]);
  });

  it.each([
    { title: "the assistant is off", setup: { writing: false }, removable: true },
    { title: "the person may not edit", setup: { role: "viewer" }, removable: false },
  ])("keeps the mark where $title", async ({ setup, removable }) => {
    await open({ ...setup, variants: stored("some") });
    expect(marks()).toEqual(["Written with AI help"]);
    expect(allById("ai-open")).toEqual([]);
    expect(allById("ai-mark-remove").length > 0).toBe(removable);
  });

  it("speaks Arabic", async () => {
    await open({ locale: "ar", variants: stored("full") });
    expect(marks()).toEqual(["كتبه الذكاء الاصطناعي"]);
    expect(byId("ai-mark-remove")?.textContent).toBe("إزالة العلامة");
  });
});
