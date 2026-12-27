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
  PROVIDER_LIST,
  stubComposerApi,
  typeInto,
  VERSION_1,
  VERSION_2,
  variantRow,
} from "../../../test/support/composer-api";

afterEach(closeApp);

const target = (channel: string, change: Record<string, unknown>) => ({
  variant_id: `0190a000-0000-7000-8000-0000000000${channel.slice(-2)}`,
  channel_id: channel,
  schedule_state: "settled",
  published_at: "2026-11-28T08:00:00.000Z",
  due_at: null,
  due_tz: null,
  hold_reason: null,
  operation: null,
  actions: ["duplicate"],
  ...change,
});
const OUT = target(CH.short, {});
const BEING_SENT = target(CH.short, { operation: { id: "o1", kind: "edit", state: "dispatching" } });
const WAITS = target(CH.thread, {
  schedule_state: "scheduled",
  published_at: null,
  due_at: "2099-01-01T09:00:00.000Z",
  due_tz: "Africa/Cairo",
  actions: ["schedule", "publish_now", "unschedule", "duplicate"],
});

interface Server {
  waiting?: string;
  patch?: () => Response | Promise<Response>;
  edit?: () => Response;
  /** Answers the next reads of the post in place of the state above. */
  reread?: (() => Promise<Response>) | undefined;
  /** The draft another person saved, read when a conflict is shown. */
  theirs?: ReturnType<typeof variantRow>[];
}

async function open(targets: ReturnType<typeof target>[], server: Server = {}) {
  const stub = stubComposerApi({
    providers: () => json({ data: PROVIDER_LIST }),
    answer: (call) => {
      if (call.method === "PATCH") {
        return server.patch?.() ?? json({ data: { id: POST, version_id: VERSION_2 } });
      }
      if (call.method === "POST" && call.path === `posts/${POST}/edit`) return server.edit?.();
      if (call.method === "GET" && call.path === `posts/${POST}/versions/${VERSION_2}`) {
        const draft = { variants: server.theirs };
        return json({ data: { id: VERSION_2, created_at: "2026-11-28T10:00:00.000Z", draft } });
      }
      if (call.method !== "GET" || call.path !== `posts/${POST}`) return undefined;
      if (server.reread) return server.reread();
      const variants = targets.map((one) => variantRow(one.channel_id, "Stored words"));
      const post = { id: POST, status: "published", current_version_id: VERSION_1, variants, targets };
      return json({ data: { ...post, waiting_edit: server.waiting ?? null } });
    },
  });
  await openApp(`/w/w1/posts/${POST}/edit`);
  await settle();
  return stub;
}

const reason = (id: string) =>
  document.getElementById(byId(id)?.getAttribute("aria-describedby") ?? "")?.textContent ?? "";
const tab = async (at: number) => {
  await click(allById("tab-channel")[at] as HTMLElement);
  await settle();
};

describe("a post that is out and lists no edit", () => {
  it.each([
    ["", OUT, "cannot be changed from here"],
    [" while a change is being sent", BEING_SENT, "A change is being sent to this channel"],
  ])("is read-only with why, and offers nothing to press%s", async (_title, one, why) => {
    await open([one]);
    expect(field("composer-base").readOnly).toBe(true);
    for (const id of ["schedule-submit", "publish-now", "edit-submit"]) expect(byId(id), id).toBeNull();
    expect(byId("post-out")?.textContent).toContain(one === OUT ? "cannot be changed" : "is being sent");
    await tab(0);
    expect(field("composer-variant-text").readOnly).toBe(true);
    expect(byId("channel-out")?.textContent).toContain(why);
  });

  it("leaves a channel still scheduled editable, and saves the one that is out as it was stored", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stub = await open([OUT, WAITS]);
    expect(byId("schedule-submit")).not.toBeNull();
    typeInto(field("composer-base"), "Changed words");
    await settle();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    const body = callsOf(stub, "PATCH", `/posts/${POST}`).at(-1)?.body as {
      draft: { variants: { channel_id: string; text: string }[] };
    };
    expect(body.draft.variants.map((one) => [one.channel_id, one.text])).toEqual([
      [CH.short, "Stored words"],
      [CH.thread, "Changed words"],
    ]);
    await tab(0);
    expect(field("composer-variant-text").readOnly).toBe(true);
    await tab(1);
    expect(field("composer-variant-text").readOnly).toBe(false);
  });

  it.each(["needs_human", "unverified", "blocked_reconnect"])(
    "says a change in %s needs a decision, not that it ends, and links the post",
    async (state) => {
      await open([target(CH.short, { operation: { id: "o1", kind: "edit", state } })]);
      const note = () => byId("post-out");
      expect(note()?.textContent).toContain("needs a decision");
      expect(note()?.querySelector("a")?.getAttribute("href")).toBe(`/w/w1/posts/${POST}`);
      await tab(0);
      expect(byId("channel-out")?.textContent).toContain("needs a decision");
      expect(byId("channel-out")?.querySelector("a")?.getAttribute("href")).toBe(`/w/w1/posts/${POST}`);
    },
  );

  it("holds the edit of another channel while a change is being sent", async () => {
    await open([BEING_SENT, target(CH.thread, { actions: ["edit", "duplicate"] })]);
    typeInto(field("composer-base"), "Changed words");
    await settle();
    expect(byId("edit-submit")?.getAttribute("aria-disabled")).toBe("true");
    expect(reason("edit-submit")).toContain("A change is being sent");
  });
});

// One channel has the post and takes an edit of it; the other is still to go.
const EDITABLE = target(CH.short, { actions: ["edit", "duplicate"] });
const SENT = () => json({ data: { id: POST, version_id: VERSION_1, operation_ids: ["x"], outcome: "ok" } });
const HELD = () =>
  json({
    data: {
      id: POST,
      version_id: VERSION_1,
      operation_ids: [],
      outcome: "needs_approval",
      request_id: "r1",
    },
  });
const save = async () => {
  await settle();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
  await settle();
};
const texts = (body: unknown) =>
  (body as { draft: { variants: { channel_id: string; text: string }[] } }).draft.variants.map((one) => [
    one.channel_id,
    one.text,
  ]);
const patches = (stub: Awaited<ReturnType<typeof open>>) => callsOf(stub, "PATCH", `/posts/${POST}`);
const edits = (stub: Awaited<ReturnType<typeof open>>) => callsOf(stub, "POST", `/posts/${POST}/edit`);
const press = async (id: string) => {
  await click(byId(id) as HTMLElement);
  await settle();
};
const timers = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

describe("a post out on one channel and still to go on another", () => {
  it("saves the shared text for the one still to go, then sends it as an edit of the other", async () => {
    timers();
    const stub = await open([EDITABLE, WAITS], { edit: SENT });
    expect(byId("edit-channels")?.textContent).toContain("Short One");
    expect(byId("publish-channels")?.textContent).toContain("Thread One");
    typeInto(field("composer-base"), "Changed words");
    await save();
    expect(texts(patches(stub).at(-1)?.body)).toEqual([
      [CH.short, "Stored words"],
      [CH.thread, "Changed words"],
    ]);
    await press("edit-submit");
    expect(texts(edits(stub)[0]?.body)).toEqual([
      [CH.short, "Changed words"],
      [CH.thread, "Changed words"],
    ]);
    expect(edits(stub)[0]?.headers["If-Match"]).toBe(`"${VERSION_2}"`);
    // What went out is what the channel now holds, so the next save carries it.
    await tab(1);
    typeInto(field("composer-variant-text"), "Later words");
    await save();
    expect(texts(patches(stub).at(-1)?.body)).toEqual([
      [CH.short, "Changed words"],
      [CH.thread, "Later words"],
    ]);
    expect(patches(stub).at(-1)?.headers["If-Match"]).toBe(`"${VERSION_1}"`);
  });

  it("saves a change of the channel still to go, and has nothing to send as an edit", async () => {
    timers();
    const stub = await open([EDITABLE, WAITS]);
    await tab(1);
    typeInto(field("composer-variant-text"), "Its own words");
    await save();
    expect(texts(patches(stub).at(-1)?.body)).toEqual([
      [CH.short, "Stored words"],
      [CH.thread, "Its own words"],
    ]);
    expect(reason("edit-submit")).toContain("There are no changes to send");
  });
});

describe("what a save carries of a channel that went out", () => {
  it("carries what a channel was last saved with once it has gone out", async () => {
    timers();
    const later = { ...WAITS, channel_id: CH.weighted, variant_id: `${POST.slice(0, -2)}f3` };
    const targets = [EDITABLE, WAITS, later];
    const stub = await open(targets);
    await tab(1);
    typeInto(field("composer-variant-text"), "Saved, then out");
    targets[1] = target(CH.thread, { actions: ["edit", "duplicate"] });
    await save();
    await tab(2);
    typeInto(field("composer-variant-text"), "Typed after");
    await save();
    expect(texts(patches(stub).at(-1)?.body)).toEqual([
      [CH.short, "Stored words"],
      [CH.thread, "Saved, then out"],
      [CH.weighted, "Typed after"],
    ]);
  });

  it("saves nothing after a conflict is settled with the other version", async () => {
    timers();
    const stub = await open([EDITABLE, WAITS], {
      patch: () => refusal("precondition_failed", 412, { current_version_id: VERSION_2 }),
      theirs: [variantRow(CH.short, "Stored words"), variantRow(CH.thread, "Their words")],
    });
    typeInto(field("composer-base"), "Changed words");
    await save();
    await press("conflict-theirs");
    await save();
    expect(patches(stub)).toHaveLength(1);
  });
});

describe("an edit beside a save", () => {
  it("holds the edit while a save is under way", async () => {
    timers();
    const stub = await open([EDITABLE, WAITS], { patch: () => new Promise<Response>(() => undefined) });
    typeInto(field("composer-base"), "Changed words");
    await save();
    expect(patches(stub)).toHaveLength(1);
    expect(reason("edit-submit")).toContain("Wait for your changes to be saved");
  });
});

describe("a post with an edit waiting for approval", () => {
  it("takes no writing and saves nothing where a channel is still to go, and links the request", async () => {
    timers();
    const stub = await open([EDITABLE, WAITS], { waiting: "r1" });
    expect(field("composer-base").readOnly).toBe(true);
    await tab(1);
    expect(field("composer-variant-text").readOnly).toBe(true);
    await save();
    expect(patches(stub)).toHaveLength(0);
    for (const id of ["edit-submit", "schedule-submit", "publish-now"]) expect(byId(id), id).toBeNull();
    expect(byId("post-held")?.textContent).toContain("waits for approval");
    expect(byId("post-held")?.querySelector("a")?.getAttribute("href")).toBe("/w/w1/approvals/r1");
  });

  it("holds the page from the edit's answer until the next read of the post decides", async () => {
    timers();
    let answer = () => undefined as undefined;
    const server: Server = {};
    server.edit = () => {
      server.reread = () =>
        new Promise<Response>((resolve) => {
          const variants = [CH.short, CH.thread].map((id) => variantRow(id, "Changed words"));
          const post = { id: POST, status: "published", current_version_id: VERSION_1, variants };
          answer = () => void resolve(json({ data: { ...post, targets: [EDITABLE, WAITS] } }));
        });
      return HELD();
    };
    await open([EDITABLE, WAITS], server);
    typeInto(field("composer-base"), "Changed words");
    await save();
    await press("edit-submit");
    expect(byId("post-held")?.querySelector("a")?.getAttribute("href")).toBe("/w/w1/approvals/r1");
    expect(field("composer-base").readOnly).toBe(true);
    await act(async () => answer());
    await settle();
    expect(byId("post-held")).toBeNull();
    expect(field("composer-base").readOnly).toBe(false);
  });

  it("still sends a newer change where every channel is out and an edit waits", async () => {
    const stub = await open([EDITABLE], { waiting: "r1", edit: HELD });
    expect(byId("post-held")).toBeNull();
    typeInto(field("composer-base"), "Changed words");
    await settle();
    await press("edit-submit");
    expect(edits(stub)).toHaveLength(1);
  });
});
