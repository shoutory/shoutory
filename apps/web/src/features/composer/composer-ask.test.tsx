import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { channelPage, click, closeApp, json, openApp, refusal, settle } from "../../../test/support/app";
import {
  byId,
  type Call,
  CH,
  CHANNELS,
  callsOf,
  detailOf,
  POST,
  stubComposerApi,
  typeInto,
  VERSION_2,
  variantRow,
} from "../../../test/support/composer-api";

// "Send for approval" in the composer: when the box shows, what it sends, and the ask once made.
const freezeClock = () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-28T10:00:00Z"));
};
beforeEach(freezeClock);
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  closeApp();
});

const REVIEWERS = [{ step_no: 1, kind: "members", min_approvals: 1, role_label: null, names: ["Sara"] }];
const DONE = { post_id: POST, variant_ids: ["v"], outcome: "needs_approval", request_id: "request-1" };
const detail = (top: Record<string, unknown>) => () =>
  detailOf([variantRow(CH.short, "Short words")], undefined, {}, undefined, top);
const CAN = { can_ask_approval: true, approval_reviewers: REVIEWERS };
const ASKED = { approval_asked: true, can_cancel_ask: true, approval_covers: true };

interface Setup {
  detail: () => Response;
  cancel?: () => Response | Promise<Response>;
}
async function open(setup: Setup) {
  const stub = stubComposerApi({
    channelList: () => channelPage(CHANNELS, null, []),
    answer: (call: Call) => {
      if (call.method === "GET" && call.path === `posts/${POST}`) return setup.detail();
      if (call.path === `posts/${POST}/approval-ask/cancel`) return setup.cancel?.() ?? json({ data: {} });
      if (call.method === "POST") return json({ data: DONE });
      return undefined;
    },
  });
  await openApp(`/w/w1/posts/${POST}/edit`, "en");
  await settle();
  return stub;
}
const press = async (id: string) => {
  await click(byId(id) as HTMLElement);
  await settle();
};
const boxOf = () => {
  const found = byId("approval-ask");
  return (found?.matches("input") ? found : found?.querySelector("input")) as
    | HTMLInputElement
    | null
    | undefined;
};
const when = async () => {
  typeInto(byId("schedule-when") as HTMLInputElement, "2026-12-01T11:00");
  await settle();
};
const bodyOf = (stub: Awaited<ReturnType<typeof open>>, path: string) =>
  callsOf(stub, "POST", `/posts/${POST}/${path}`)[0]?.body as Record<string, unknown> | undefined;

describe("the box", () => {
  it.each([
    { title: "the server says the caller may ask", top: CAN, shown: true },
    { title: "the server says they may not", top: { can_ask_approval: false }, shown: false },
    { title: "there is no policy", top: {}, shown: false },
  ])("when $title, it shows: $shown, and unchecked", async ({ top, shown }) => {
    await open({ detail: detail(top) });
    expect(byId("approval-ask") !== null).toBe(shown);
    if (shown) expect(boxOf()?.checked).toBe(false);
    expect(byId("schedule-submit")?.textContent).toBe("Schedule");
  });

  it("when checked, the button says Submit for approval and names who reviews", async () => {
    await open({ detail: detail(CAN) });
    expect(byId("approval-reviewers")).toBeNull();
    await click(boxOf() as HTMLElement);
    await settle();
    expect(byId("schedule-submit")?.textContent).toBe("Submit for approval");
    expect(byId("approval-reviewers")?.textContent).toContain("Sara");
  });

  it.each([
    { title: "a ticked box", top: CAN, tick: true },
    { title: "a covered post", top: { approval_covers: true, approval_reviewers: REVIEWERS }, tick: false },
  ])("lists the reviewers once, below the buttons, for $title", async ({ top, tick }) => {
    await open({ detail: detail(top) });
    if (tick) await click(boxOf() as HTMLElement);
    await settle();
    const lists = [...document.querySelectorAll('[data-testid="approval-reviewers"]')];
    expect(lists).toHaveLength(1);
    const after = (byId("publish-now") as HTMLElement).compareDocumentPosition(lists[0] as Node);
    expect(after & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    if (tick) expect(boxOf()?.getAttribute("aria-describedby")).toContain((lists[0] as Element).id);
  });

  it("says that nobody else is named on a step whose only named approver is the caller", async () => {
    const alone = [{ ...REVIEWERS[0], names: [] }];
    await open({ detail: detail({ ...CAN, approval_reviewers: alone }) });
    await click(boxOf() as HTMLElement);
    await settle();
    expect(byId("approval-reviewers")?.textContent).toContain("Nobody else is named on this step.");
  });

  it.each(["schedule", "publish"] as const)("%s sends require_approval only when checked", async (action) => {
    for (const checked of [false, true]) {
      const stub = await open({ detail: detail(CAN) });
      if (checked) await click(boxOf() as HTMLElement);
      if (action === "schedule") await when();
      await press(action === "schedule" ? "schedule-submit" : "publish-now");
      expect(bodyOf(stub, action)?.require_approval).toBe(checked ? true : undefined);
      // Closing the app brings the real clock back.
      closeApp();
      freezeClock();
    }
  });
});

// One target sent already, one scheduled and one not yet: the ask names both unsent ones.
const partly = () => {
  const rows = [
    ["0190a000-0000-7000-8000-00000000e021", "en", "settled", []],
    ["0190a000-0000-7000-8000-00000000e022", "ar", "scheduled", ["schedule", "publish_now"]],
    ["0190a000-0000-7000-8000-00000000e023", "fr", "draft", ["schedule", "publish_now"]],
  ] as const;
  const targets = rows.map(([id, locale, state, actions]) => ({
    variant_id: id,
    channel_id: CH.short,
    locale,
    schedule_state: state,
    published_at: state === "settled" ? "2026-11-01T09:00:00Z" : null,
    due_at: state === "scheduled" ? "2026-12-01T09:00:00.000Z" : null,
    due_tz: state === "scheduled" ? "Africa/Cairo" : null,
    hold_reason: null,
    actions,
  }));
  return json({
    data: {
      id: POST,
      status: "scheduled",
      current_version_id: VERSION_2,
      variants: rows.map(([, locale]) => variantRow(CH.short, `words ${locale}`, { locale })),
      targets,
      ...CAN,
    },
  });
};

describe("asking over a partly published post", () => {
  it("sends every unsent target", async () => {
    const stub = await open({ detail: partly });
    await click(boxOf() as HTMLElement);
    await when();
    await press("schedule-submit");
    const sent = (bodyOf(stub, "schedule")?.variant_ids ?? []) as string[];
    expect(sent.toSorted()).toEqual([
      "0190a000-0000-7000-8000-00000000e022",
      "0190a000-0000-7000-8000-00000000e023",
    ]);
  });
});

describe("a post already sent for approval", () => {
  it("shows the line and Cancel instead of the box, and keeps the chosen time after cancelling", async () => {
    let asked = true;
    const stub = await open({
      detail: () => detail(asked ? ASKED : CAN)(),
      cancel: () => {
        asked = false;
        return json({ data: {} });
      },
    });
    expect([byId("approval-asked") !== null, byId("approval-ask")]).toEqual([true, null]);
    await when();
    await press("approval-ask-cancel");
    expect(callsOf(stub, "POST", "/approval-ask/cancel")).toHaveLength(1);
    expect([byId("approval-asked"), byId("approval-ask") !== null]).toEqual([null, true]);
    expect((byId("schedule-when") as HTMLInputElement).value).toBe("2026-12-01T11:00");
  });

  it("offers no Cancel to someone who may not", async () => {
    await open({ detail: detail({ ...ASKED, can_cancel_ask: false }) });
    expect([byId("approval-asked") !== null, byId("approval-ask-cancel")]).toEqual([true, null]);
    expect(byId("schedule-submit")?.textContent).toBe("Submit for approval");
  });

  it("shows the cancel as working and sends one request for two presses", async () => {
    let release: (answer: Response) => void = () => undefined;
    const stub = await open({
      detail: detail(ASKED),
      cancel: () => new Promise<Response>((done) => (release = done)),
    });
    const button = byId("approval-ask-cancel") as HTMLElement;
    await click(button);
    await click(button);
    expect(button.getAttribute("aria-busy")).toBe("true");
    await act(async () => release(json({ data: {} })));
    expect(callsOf(stub, "POST", "/approval-ask/cancel")).toHaveLength(1);
  });
});

describe("taking an ask back", () => {
  it("puts the focus on the schedule button once the ask is taken back", async () => {
    await open({ detail: detail(ASKED) });
    await press("approval-ask-cancel");
    expect(document.activeElement).toBe(byId("schedule-submit"));
  });

  it("reads the post again and says the request was already cancelled", async () => {
    const stub = await open({
      detail: detail(ASKED),
      cancel: () => refusal("conflict", 409, { reason: "not_asked" }),
    });
    const reads = () => callsOf(stub, "GET", `/posts/${POST}`).length;
    const before = reads();
    await press("approval-ask-cancel");
    expect(reads()).toBeGreaterThan(before);
    expect(byId("schedule-failure")?.textContent).toContain("This request was already cancelled.");
  });

  it("says why Cancel is off without a connection", async () => {
    await open({ detail: detail(ASKED) });
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await act(async () => window.dispatchEvent(new Event("offline")));
    const button = byId("approval-ask-cancel") as HTMLElement;
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(byId("approval-asked")?.textContent).toContain("You are offline. This needs the server.");
  });

  it("says the cancel did not happen and keeps the line", async () => {
    await open({ detail: detail(ASKED), cancel: () => refusal("conflict", 409, {}) });
    await press("approval-ask-cancel");
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    expect(byId("approval-asked")).not.toBeNull();
  });
});
