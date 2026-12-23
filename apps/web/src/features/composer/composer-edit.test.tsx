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
  stubComposerApi,
  typeInto,
  VERSION_1,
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
  /** One text for both targets, so the composer shows it as the shared text. */
  same?: string;
  patch?: (call: Call) => Response;
  locale?: "en" | "ar";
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
    return setup.edit?.(call) ?? json({ data: { id: POST, version_id: VERSION_1, operation_ids: ["x"] } });
  }
  if (call.method === "POST" && call.path === `posts/${POST}/duplicate`)
    return json({ data: { id: NEW_POST, version_id: VERSION_1, dropped: [] } }, 201);
  return undefined;
}

async function open(setup: Setup = {}) {
  const first = live(CH.short, setup.same ?? "Live words", ["edit", "duplicate"]);
  const parts = [setup.waiting ? waitingForApproval() : first];
  if (setup.both) parts.push(live(CH.thread, setup.same ?? "Other words", ["duplicate"]));
  const stub = stubComposerApi({
    answer: (call) => {
      if (call.method === "GET" && call.path === "snippets" && setup.variables) {
        return json({ data: setup.variables, meta: { next_cursor: null } });
      }
      if (call.method === "GET" && call.path === `posts/${POST}`) {
        return json({
          data: {
            id: POST,
            status: "published",
            current_version_id: VERSION_1,
            variants: parts.map((one) => one.variant),
            targets: parts.map((one) => one.target),
          },
        });
      }
      return written(setup, call);
    },
  });
  const opened = await openApp(`/w/w1/posts/${POST}/edit`, setup.locale ?? "en", setup.state);
  await settle();
  return { stub, ...opened };
}

const change = async (text: string) => {
  typeInto(field("composer-base"), text);
  await settle();
};
const save = async () => {
  await click(byId("edit-submit") as HTMLElement);
  await settle();
};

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

  it("is not locked while nothing went out", async () => {
    await open({ waiting: true });
    for (const box of boxes()) expect(box.getAttribute("aria-disabled")).toBeNull();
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
    ["ar", "بانتظار الموافقة. يبقى المنشور كما هو حتى تتم الموافقة."],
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
  const way = "Withdraw it, or have it decided, then try again.";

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
