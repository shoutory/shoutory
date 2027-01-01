import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { click, closeApp, json, openApp, refusal, settle } from "../../../test/support/app";
import {
  allById,
  byId,
  type Call,
  CH,
  callsOf,
  field,
  POST,
  PROVIDER_LIST,
  stubComposerApi,
  typeInto,
  VERSION_1,
  VERSION_2,
  variantRow,
} from "../../../test/support/composer-api";

afterEach(closeApp);

const LIVE = "2026-11-28T08:00:00.000Z";
const NEW_POST = "0190a000-0000-7000-8000-00000000a002";

const live = (channel: string, text: string, actions: string[]) => ({
  variant: variantRow(channel, text),
  target: {
    variant_id: `0190a000-0000-7000-8000-00000000e0${channel.slice(-2)}`,
    channel_id: channel,
    schedule_state: "settled",
    published_at: LIVE,
    due_at: null,
    due_tz: null,
    hold_reason: null,
    actions,
  },
});

interface Setup {
  edit?: (call: Call) => Response;
  both?: boolean;
  waiting?: boolean;
  state?: unknown;
  variables?: unknown[];
  /** What the first network declares, in place of the usual list. */
  providers?: unknown[];
  /** What the stored variant of the first channel holds beside its text. */
  stored?: Record<string, unknown>;
  /** One text for both targets, so the composer shows it as the shared text. */
  same?: string;
  patch?: (call: Call) => Response;
  locale?: "en" | "ar";
  /** A second channel that is still to go. */
  later?: boolean;
  /** An edit is held for an approver. */
  asks?: boolean;
}

// A post that waits for approval: the server lists Edit for it, but nothing went out.
const waitingForApproval = () => {
  const part = live(CH.short, "Waiting words", ["edit", "duplicate"]);
  return { ...part, target: { ...part.target, schedule_state: "needs_approval", published_at: null } };
};

// The writes a composer may send for the post.
function written(setup: Setup, call: Call): Response | undefined {
  if (call.method === "PATCH" && call.path === `posts/${POST}`) return setup.patch?.(call);
  if (call.method === "POST" && call.path === `posts/${POST}/edit`) {
    const version = setup.asks ? VERSION_1 : VERSION_2;
    const data = { id: POST, version_id: version, operation_ids: ["x"] };
    const asked = setup.asks ? { outcome: "needs_approval", request_id: "q" } : {};
    return setup.edit?.(call) ?? json({ data: { ...data, ...asked } });
  }
  if (call.method === "POST" && call.path === `posts/${POST}/duplicate`)
    return json({ data: { id: NEW_POST, version_id: VERSION_1, dropped: [] } }, 201);
  return undefined;
}

const stillToGo = () => {
  const part = live(CH.thread, "Later words", ["schedule", "duplicate"]);
  return { ...part, target: { ...part.target, schedule_state: "scheduled", published_at: null } };
};

function partsOf(setup: Setup) {
  const first = live(CH.short, setup.same ?? "Live words", ["edit", "duplicate"]);
  Object.assign(first.variant, setup.stored);
  const parts = [setup.waiting ? waitingForApproval() : first];
  if (setup.both) parts.push(live(CH.thread, setup.same ?? "Other words", ["duplicate"]));
  if (setup.later) parts.push(stillToGo());
  return parts;
}

// While an accepted edit is being sent, its channels list the operation and no edit.
const beingSent = <T extends { published_at: string | null; actions: string[] }>(target: T) =>
  target.published_at !== null && target.actions.includes("edit")
    ? { ...target, actions: ["duplicate"], operation: { id: "o1", state: "dispatching" } }
    : target;

// The post as the server holds it: an edit it took is what the next read answers with.
function serverOf(setup: Setup) {
  const parts = partsOf(setup);
  const now = { version: VERSION_1, sending: false, waiting: null as string | null };
  const read = () =>
    json({
      data: {
        id: POST,
        status: "published",
        current_version_id: now.version,
        variants: parts.map((one) => one.variant),
        targets: parts.map((one) => (now.sending ? beingSent(one.target) : one.target)),
        waiting_edit: now.waiting,
      },
    });
  const answer = (call: Call): Response | undefined => {
    if (call.method === "GET" && call.path === "snippets" && setup.variables) {
      return json({ data: setup.variables, meta: { next_cursor: null } });
    }
    if (call.method === "GET" && call.path === `posts/${POST}`) return read();
    if (call.method === "POST" && call.path === `posts/${POST}/edit`) {
      if (setup.asks) now.waiting = "q";
      else if (!setup.edit) Object.assign(now, { version: VERSION_2, sending: true });
    }
    return written(setup, call);
  };
  return { answer, end: () => Object.assign(now, { sending: false }) };
}

async function open(setup: Setup = {}) {
  const server = serverOf(setup);
  const stub = stubComposerApi({
    providers: () => json({ data: setup.providers ?? PROVIDER_LIST }),
    answer: server.answer,
  });
  const opened = await openApp(`/w/w1/posts/${POST}/edit`, setup.locale ?? "en", setup.state);
  await settle();
  return { stub, server, ...opened };
}

const change = async (text: string) => {
  typeInto(field("composer-base"), text);
  await settle();
};
const save = async () => {
  await click(byId("edit-submit") as HTMLElement);
  await settle();
};

// A network that draws a card and two settings, and whose edit takes one of them.
const EDITS_ONE_SETTING = PROVIDER_LIST.map((one) =>
  one.id === "short_net"
    ? {
        ...one,
        capabilities: ["text", "image", "link_card"],
        settings: [
          { key: "sensitive", type: "boolean", default: false, allowed: null },
          { key: "spoiler_text", type: "string", default: "", allowed: null },
        ],
        edit_settings: ["sensitive"],
      }
    : one,
);

describe("editing a post that is live", () => {
  it("offers an edit instead of scheduling, and never saves a draft behind the person's back", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { stub } = await open();
    expect(byId("schedule-submit")).toBeNull();
    expect(byId("publish-now")).toBeNull();
    await change("Better words");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(callsOf(stub, "PATCH", `/posts/${POST}`)).toHaveLength(0);
  });

  it("sends the edit against the version it read with a key, then says it went to the queue", async () => {
    const { stub } = await open({ both: true });
    await change("Better words");
    await save();
    const [call] = callsOf(stub, "POST", `/posts/${POST}/edit`);
    expect(call?.headers["If-Match"]).toBe(`"${VERSION_1}"`);
    expect(call?.headers["Idempotency-Key"]).toBeTruthy();
    const body = call?.body as { draft: { variants: { channel_id: string; text: string }[] } };
    expect(body.draft.variants.map((one) => [one.channel_id, one.text])).toEqual([
      [CH.short, "Better words"],
      [CH.thread, "Other words"],
    ]);
    expect(byId("edit-sent")?.textContent).toContain("Sent to the queue");
    expect(document.body.textContent).not.toContain("Published");
  });

  it("sends a target it may not edit as it was loaded, whatever the shared text and the variables say", async () => {
    const { stub } = await open({
      both: true,
      same: "Hi {{shop}}",
      variables: [{ id: "v1", kind: "variable", name: "shop", body_preview: "Joe", version: 1 }],
    });
    await change("Bye {{shop}}");
    await save();
    const [call] = callsOf(stub, "POST", `/posts/${POST}/edit`);
    const body = call?.body as { draft: { variants: { channel_id: string; text: string }[] } };
    expect(body.draft.variants.map((one) => [one.channel_id, one.text])).toEqual([
      [CH.short, "Bye Joe"],
      [CH.thread, "Hi {{shop}}"],
    ]);
  });

  it("sends a variable with its value written in, as the checks counted it", async () => {
    const { stub } = await open({
      variables: [{ id: "v1", kind: "variable", name: "shop", body_preview: "Joe", version: 1 }],
    });
    await change("Hi {{shop}}");
    await save();
    const [call] = callsOf(stub, "POST", `/posts/${POST}/edit`);
    const body = call?.body as { draft: { variants: { text: string }[] } };
    expect(body.draft.variants.map((one) => one.text)).toEqual(["Hi Joe"]);
  });
});

describe("a post that waits for approval", () => {
  it("opens with the submit button, not the edit of a live post", async () => {
    await open({ waiting: true });
    expect(byId("schedule-submit")).not.toBeNull();
    expect(byId("edit-submit")).toBeNull();
  });
});

describe("the send button and the result of an edit", () => {
  it("stays on the page after the send, announces it in a live region that was already there, and opens the post on request", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { router } = await open();
    const region = byId("edit-live");
    expect(region?.getAttribute("role")).toBe("status");
    await change("Better words");
    await save();
    expect(byId("edit-live")).toBe(region);
    expect(region?.contains(byId("edit-sent"))).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(router.state.location.pathname).toBe(`/w/w1/posts/${POST}/edit`);
    await click(byId("edit-open") as HTMLElement);
    await settle();
    expect(router.state.location.pathname).toBe(`/w/w1/posts/${POST}`);
  });
});

describe("the save line after an edit is sent", () => {
  it.each([
    ["queued", undefined],
    [
      "held for approval",
      () =>
        json({
          data: {
            id: POST,
            version_id: VERSION_1,
            operation_ids: [],
            outcome: "needs_approval",
            request_id: "q",
          },
        }),
    ],
  ])("leaves no line saying the change is unsaved once it is %s", async (_name, edit) => {
    await open(edit ? { edit } : {});
    await change("Better words");
    await act(async () => {
      field("composer-base").dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    await save();
    expect(byId("save-indicator")?.dataset.state).not.toBe("unsaved");
    expect(byId("save-indicator")?.textContent).not.toContain("Unsaved");
  });
});

describe("when the send of an edit is offered", () => {
  it("is not offered while nothing has changed", async () => {
    await open();
    const button = byId("edit-submit") as HTMLElement;
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(button.getAttribute("aria-describedby") ?? "")?.textContent).toContain(
      "change",
    );
  });

  it("is not offered while the text is over the limit", async () => {
    await open();
    await change("z".repeat(40));
    expect(byId("edit-submit")?.getAttribute("aria-disabled")).toBe("true");
  });

  it("does not show how long the edit window lasts, because the page is not told", async () => {
    await open();
    expect(document.body.textContent).not.toContain("more hours");
  });
});

const wait = async (ms: number) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
  await settle();
};

describe("while an accepted edit is being sent", () => {
  const timers = () =>
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  const patches = (stub: Awaited<ReturnType<typeof open>>["stub"]) =>
    callsOf(stub, "PATCH", `/posts/${POST}`);
  const edits = (stub: Awaited<ReturnType<typeof open>>["stub"]) =>
    callsOf(stub, "POST", `/posts/${POST}/edit`);
  // A still-to-go channel follows the shared text, so its words are saved before the edit can be sent.
  const saved = () => json({ data: { id: POST, version_id: VERSION_1 } });

  it.each<[string, Setup]>([
    ["a post out on every channel", {}],
    ["a post with another channel still to go", { later: true, patch: saved }],
  ])("%s: keeps the answer, saves nothing, and takes a second change after", async (_name, setup) => {
    timers();
    const { stub, server } = await open(setup);
    const region = byId("edit-live");
    await change("Better words");
    await wait(2500);
    await save();
    const before = patches(stub).length;
    await wait(2500);
    expect(patches(stub)).toHaveLength(before);
    expect(byId("conflict-dialog")).toBeNull();
    expect(byId("edit-live")).toBe(region);
    expect(region?.contains(byId("edit-sent"))).toBe(true);
    expect(byId("edit-open")).not.toBeNull();
    server.end();
    await wait(5000);
    expect(field("composer-base").readOnly).toBe(false);
    expect(byId("edit-live")).toBe(region);
    expect(byId("edit-sent")).not.toBeNull();
    await change("Newer words");
    expect(byId("edit-sent")).toBeNull();
    await wait(2500);
    await save();
    const next = setup.later ? patches(stub)[before] : edits(stub)[1];
    expect(next?.headers["If-Match"]).toBe(`"${VERSION_2}"`);
    expect(edits(stub)).toHaveLength(2);
  });

  it("keeps the answer that the edit waits for approval, when the page is then held", async () => {
    timers();
    const { server: _, ...page } = await open({ later: true, patch: saved, asks: true });
    await change("Better words");
    await wait(2500);
    await save();
    expect(byId("post-held")).not.toBeNull();
    expect(byId("edit-live")?.contains(byId("edit-waiting"))).toBe(true);
    expect(byId("edit-open")).not.toBeNull();
    expect(callsOf(page.stub, "POST", `/posts/${POST}/edit`)).toHaveLength(1);
  });
});

describe("what an edit cannot change on a live post", () => {
  it("locks the files and the parts, and says to duplicate the post for them", async () => {
    await open({ both: true });
    for (const id of ["media-add-library", "media-upload", "part-add"]) {
      const control = byId(id);
      expect(control === null || control.getAttribute("aria-disabled") === "true", id).toBe(true);
    }
    expect(byId("edit-locked")?.textContent).toMatch(/duplicate/i);
  });

  it("locks the link card, the type and each setting the network's edit does not take", async () => {
    const card = { uri: "https://example.com/a", title: "Page title", description: "Page words" };
    await open({ providers: EDITS_ONE_SETTING, stored: { card, settings: {} } });
    await click(allById("tab-channel")[0] as HTMLElement);
    await settle();
    expect(byId("variant-post-type")?.getAttribute("aria-disabled")).toBe("true");
    expect(field("card-title").readOnly).toBe(true);
    expect(byId("card-remove")).toBeNull();
    expect(field("setting-spoiler_text").readOnly).toBe(true);
    expect(byId("setting-sensitive")?.querySelector("input")?.getAttribute("aria-disabled")).toBeNull();
    expect(byId("edit-locked")?.textContent).toMatch(/link card/i);
    expect(byId("edit-locked")?.textContent).toMatch(/settings/i);
  });
});

describe("a copy that left out the channels that have the post", () => {
  it("says which, in a sentence of its own, and never calls them turned off", async () => {
    await open({ both: true, state: { dropped: [], not_repeated: [CH.thread] } });
    expect(byId("copy-not-repeated")?.textContent).toMatch(/have the post, may have it, or will get it/);
    expect(byId("copy-dropped")).toBeNull();
  });
});

describe("what the server refuses to edit", () => {
  const lists = (reason: string, actions: string[]) =>
    json({ error: { code: "conflict", message: "x", requestId: "r", details: { reason, actions } } }, 409);

  it.each<[string, () => Response, string, boolean]>([
    ["a post being sent", () => lists("post_in_flight", ["duplicate"]), "being posted right now", true],
    [
      "the end of the edit window",
      () => refusal("conflict", 409, { reason: "edit_window_closed" }),
      "time for editing",
      false,
    ],
    ["a channel with a record", () => lists("variant_has_history", ["duplicate"]), "posting record", true],
    ["an archived post", () => lists("post_archived", ["duplicate"]), "archived", true],
  ])(
    "%s is explained, with the copy offered only when the server lists it",
    async (_name, answer, words, copy) => {
      await open({ edit: answer });
      await change("Better words");
      await save();
      expect(byId("edit-failure")?.textContent).toContain(words);
      expect(byId("edit-failure")?.textContent?.includes("Duplicate to draft")).toBe(copy);
      expect(byId("edit-sent")).toBeNull();
    },
  );

  it("a newer version means reloading, not sending again", async () => {
    await open({ edit: () => refusal("precondition_failed", 412, { current_version_id: VERSION_1 }) });
    await change("Better words");
    await save();
    expect(byId("edit-stale")?.textContent).toContain("changed");
  });

  it("the copy is made by the server from the body on screen and opened", async () => {
    const { stub, router } = await open({
      edit: () =>
        json(
          {
            error: {
              code: "conflict",
              message: "x",
              requestId: "r",
              details: { reason: "post_archived", actions: ["duplicate"] },
            },
          },
          409,
        ),
    });
    await change("Better words");
    await save();
    await click(allById("refusal-duplicate")[0] as HTMLElement);
    await settle();
    const made = callsOf(stub, "POST", `/posts/${POST}/duplicate`).at(-1);
    const body = made?.body as { draft: { variants: { text: string }[] } };
    expect(body.draft.variants[0]?.text).toBe("Better words");
    expect(router.state.location.pathname).toBe(`/w/w1/posts/${NEW_POST}/edit`);
  });
});

describe("the channel picker of a live post", () => {
  const boxes = () =>
    [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].filter(
      (box) => box.closest('[data-testid="picker-all"], [data-testid="picker-channel"]') !== null,
    );
  const reasonOf = (box: Element) =>
    (box.getAttribute("aria-describedby") ?? "")
      .split(" ")
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" ");

  it.each([
    ["en", "The channels cannot be changed, because this post is already live."],
    ["ar", "لا يمكن تغيير القنوات لأن المنشور نُشر بالفعل."],
  ] as const)("is locked, stays reachable and says why in %s", async (locale, words) => {
    await open({ locale });
    expect(boxes().length).toBeGreaterThan(1);
    for (const box of boxes()) {
      expect(box.getAttribute("aria-disabled")).toBe("true");
      expect(box.disabled).toBe(false);
      expect(reasonOf(box)).toContain(words);
      expect(box.closest("label")?.querySelector("[data-locked]")).not.toBeNull();
    }
    const before = boxes().map((box) => box.checked);
    for (const box of boxes()) await click(box);
    expect(boxes().map((box) => box.checked)).toEqual(before);
  });

  it("is not locked as live while nothing went out, only the channel that waits", async () => {
    await open({ waiting: true });
    expect(byId("picker-locked")).toBeNull();
    const held = boxes().filter((box) => box.getAttribute("aria-disabled") === "true");
    expect(held.map((box) => box.value)).toEqual([CH.short]);
  });
});

describe("an edit that waits for approval", () => {
  const waits = () =>
    json({
      data: {
        id: POST,
        version_id: VERSION_1,
        operation_ids: [],
        outcome: "needs_approval",
        request_id: "q",
      },
    });

  it.each([
    ["en", "Waiting for approval. The post stays as it was until an approver agrees."],
    ["ar", "بانتظار الموافقة. يبقى المنشور كما هو حتى يوافق معتمِد."],
  ] as const)("says so in %s and not that it went to the queue", async (locale, words) => {
    await open({ edit: waits, locale });
    await change("Better words");
    await save();
    expect(byId("edit-live")?.contains(byId("edit-waiting"))).toBe(true);
    expect(byId("edit-waiting")?.textContent).toContain(words);
    expect(byId("edit-sent")).toBeNull();
    expect(byId("edit-open")).not.toBeNull();
    expect(byId("edit-submit")).toBeNull();
  });
});

describe("a change refused because another one waits for approval", () => {
  const open409 = () => refusal("conflict", 409, { reason: "request_already_open" });
  const way = "Wait for the decision, or take the request back.";

  it("says the way out after sending an edit", async () => {
    await open({ edit: open409 });
    await change("Better words");
    await save();
    expect(byId("edit-failure")?.textContent).toContain(way);
  });

  it("says the way out after a save, not only that the save failed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await open({ waiting: true, patch: open409 });
    await change("Better words");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    await settle();
    expect(byId("save-failure")?.textContent).toContain("already waiting for approval");
    expect(byId("save-failure")?.textContent).toContain(way);
  });
});

describe("the channels a copy left out", () => {
  it("are named once in a note, and the state that carried them is cleared", async () => {
    const { host, router } = await open({ state: { dropped: [CH.thread] } });
    expect(host.querySelector('[data-testid="copy-dropped"]')).not.toBeNull();
    expect(router.state.location.state).toBeNull();
  });

  it("can be dismissed once they are read", async () => {
    const { host } = await open({ state: { dropped: [CH.thread] } });
    await click(host.querySelector('[data-testid="copy-dropped-dismiss"]') as HTMLElement);
    await settle();
    expect(host.querySelector('[data-testid="copy-dropped"]')).toBeNull();
  });

  it("are named each in its own direction run", async () => {
    const { host } = await open({ state: { dropped: [CH.thread] } });
    expect(host.querySelector('[data-testid="copy-dropped"]')?.textContent).toContain("⁨");
  });

  it("a page opened without copy state has no note", async () => {
    const { host } = await open();
    expect(host.querySelector('[data-testid="copy-dropped"]')).toBeNull();
  });
});
