import { afterEach, describe, expect, it, vi } from "vitest";
import {
  byText,
  click,
  closeApp,
  confirmPassword,
  json,
  openApp,
  refusal,
  settle,
  stepUpField,
  type,
  uuidWorkspaces,
} from "../../../test/support/app";
import {
  bodyOf,
  detailAnswer,
  detailTarget,
  OPERATION,
  operation,
  POST_WS,
  type PostApi,
  postId,
  stubPostApi,
} from "../../../test/support/post-api";
import { forgetZone, UNKNOWN } from "../../../test/support/unknown-zone";

afterEach(closeApp);

const PATH = `/w/${POST_WS}/posts/${postId(1)}`;
const ACK_NOT_THERE = "I checked and it is not there; I understand posting again could create a duplicate";
const ACK_REPLACE = "I understand the first post may still appear and I may get a duplicate";
const LOOK = "look at the channel, and delete one if both are there.";

const held = (op: Record<string, unknown>, change: Record<string, unknown> = {}) =>
  detailTarget({
    published_at: null,
    schedule_state: "held",
    actions: ["resolve", "duplicate"],
    operation: operation(op),
    ...change,
  });
// The server lists what may be settled and whether a fresh password is asked; the screen offers exactly that.
const STEPPED_KINDS = new Set(["attest_published", "attest_not_executed", "supersede", "confirm_removed"]);
const listed = (...kinds: string[]) => kinds.map((kind) => ({ kind, step_up: STEPPED_KINDS.has(kind) }));
const UNCLEAR_KINDS = ["attest_published", "attest_not_executed", "supersede", "dismiss"];
const UNCLEAR_OP = { state: "needs_human", effect: "possible" };
const UNCLEAR = held({ ...UNCLEAR_OP, resolutions: listed(...UNCLEAR_KINDS) });
const PAST_DUE = held({
  state: "needs_human",
  effect: "none",
  reason_code: "past_due_after_reconnect",
  resolutions: listed("publish_late", "reschedule", "drop"),
});
const UNVERIFIED = held({
  state: "unverified",
  effect: "possible",
  resolutions: listed("attest_published", "supersede"),
});
const MISSED = held(
  { state: "missed", effect: "none", resolutions: listed("publish_late", "reschedule") },
  { schedule_state: "settled" },
);
const DELETE_UNKNOWN = held(
  {
    kind: "delete",
    state: "needs_human",
    effect: "possible",
    resolutions: listed("confirm_removed", "dismiss"),
  },
  { published_at: "2026-11-27T10:00:00.000Z", presence: "removal_unknown" },
);
const EDIT_UNCLEAR = held({
  kind: "edit",
  state: "needs_human",
  effect: "possible",
  resolutions: listed(...UNCLEAR_KINDS),
});

const done = (kind: string, waits = false) =>
  json({ data: { operation_id: OPERATION, kind, new_operation_id: null, awaiting_approval: waits } });
const answers = (...targets: unknown[]): PostApi => ({ postDetail: () => detailAnswer(targets) });

async function visit(api: PostApi, locale: "en" | "ar" = "en") {
  const stub = stubPostApi({ workspaces: uuidWorkspaces(), ...api });
  const opened = await openApp(PATH, locale);
  await settle();
  return { stub, ...opened };
}
async function open(api: PostApi, locale?: "en" | "ar") {
  const opened = await visit(api, locale);
  click(opened.host.querySelector('[data-testid="action-resolve"]') as HTMLElement);
  await settle();
  return opened;
}
const dialog = () => document.body.querySelector<HTMLElement>('[data-testid="resolve-dialog"]');
const byId = (id: string) => document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const choose = (kind: string) => click(byId(`resolve-choice-${kind}`)?.querySelector("input") as HTMLElement);
const typeInto = (id: string, text: string) => type(byId(id) as HTMLInputElement, text);
// The message a field points at through aria-describedby: a field error is shown there, not in a test id of its own.
const errorOf = (id: string) =>
  (byId(id)?.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .map((part) => document.getElementById(part)?.textContent ?? "")
    .join(" ");
const choiceKinds = () =>
  [...document.body.querySelectorAll<HTMLElement>('[data-testid^="resolve-choice-"]')].map((one) =>
    (one.dataset.testid ?? "").replace("resolve-choice-", ""),
  );
const submit = async () => {
  click(byId("resolve-submit") as HTMLElement);
  await settle();
};
const posts = (stub: ReturnType<typeof stubPostApi>, part: string) =>
  stub.mock.calls.filter(([url, init]) => url.includes(part) && init?.method === "POST");

const STATES: [string, unknown, string, string, string[]][] = [
  [
    "an unclear outcome",
    UNCLEAR,
    "Check and resolve",
    "We could not confirm whether this was posted",
    ["attest_published", "attest_not_executed", "supersede", "dismiss"],
  ],
  [
    "an unclear edit",
    EDIT_UNCLEAR,
    "Check and resolve",
    "We could not confirm the change",
    ["attest_published", "attest_not_executed", "supersede", "dismiss"],
  ],
  [
    "past due after a reconnect",
    PAST_DUE,
    "Choose what to do",
    "Nothing was posted; its time passed",
    ["publish_late", "reschedule", "drop"],
  ],
  [
    "a post that was never confirmed",
    UNVERIFIED,
    "Resolve",
    "Could not be confirmed",
    ["attest_published", "supersede"],
  ],
  [
    "a missed post",
    MISSED,
    "Choose what to do",
    "Nothing was posted; its time passed",
    ["publish_late", "reschedule"],
  ],
  [
    "a removal that could not be confirmed",
    DELETE_UNKNOWN,
    "Confirm it was removed",
    "We could not confirm it was removed",
    ["confirm_removed", "dismiss"],
  ],
];

describe("the choices of each state", () => {
  it.each(STATES)("%s", async (_name, row, button, title, kinds) => {
    const { host } = await visit(answers(row));
    expect(byId("action-resolve")?.textContent ?? host.textContent).toContain(button);
    click(byId("action-resolve") as HTMLElement);
    await settle();
    expect(document.body.querySelector('[role="dialog"] h2')?.textContent).toBe(title);
    expect(choiceKinds()).toEqual(kinds);
  });
});

describe("a missed post the network did not accept", () => {
  it("says so, with the same choices", async () => {
    await open(
      answers(
        held(
          {
            state: "missed",
            effect: "none",
            reason_code: "provider_not_accepting",
            resolutions: listed("publish_late", "reschedule"),
          },
          { schedule_state: "settled" },
        ),
      ),
    );
    expect(dialog()?.textContent).toContain("did not accept it before its time passed");
    expect(dialog()?.textContent).not.toContain("we never send late");
    expect(choiceKinds()).toEqual(["publish_late", "reschedule"]);
  });
});

describe("what a choice asks for", () => {
  it("a post past due names no duplicate risk and asks for no sentence", async () => {
    await open(answers(PAST_DUE));
    expect(dialog()?.textContent).not.toMatch(/duplicate/i);
    expect(byId("resolve-ack")).toBeNull();
    choose("publish_late");
    expect(byId("resolve-ack")).toBeNull();
  });

  it("an unclear outcome says to look at the channel first and never says unknown or operation", async () => {
    await open(answers(UNCLEAR));
    expect(dialog()?.textContent).toMatch(/Acme Page/);
    expect(dialog()?.textContent).not.toMatch(/unknown|operation|ledger|reconcil/i);
  });

  it("offers only the kinds the server lists, and sends a kind it marks as needing no password the ordinary way", async () => {
    const some = held({
      state: "needs_human",
      effect: "possible",
      resolutions: [{ kind: "supersede", step_up: false }],
    });
    let sent: unknown;
    const { stub } = await open({
      ...answers(some),
      resolve: ({ confirmed }) => {
        sent = confirmed;
        return done("supersede");
      },
    });
    expect(choiceKinds()).toEqual(["supersede"]);
    expect(dialog()?.textContent).toContain(`no longer look for the first one: ${LOOK}`);
    choose("supersede");
    typeInto("resolve-ack", ACK_REPLACE);
    await submit();
    expect(byId("resolve-result")?.textContent).toContain(`no longer look for the first one: ${LOOK}`);
    expect(byId("resolve-result")?.textContent).not.toMatch(/watching/);
    expect(sent).toBe(false);
    expect(posts(stub, "/resolutions/confirmed")).toHaveLength(0);
  });
});

describe("a send whose post is known to be out already", () => {
  it("says so from the read, before any choice is made", async () => {
    const out = held({ ...UNCLEAR_OP, resolutions: listed("supersede"), already_published: true });
    const { stub } = await open(answers(out));
    expect(byId("resolve-already")?.textContent).toMatch(/already published/);
    expect(posts(stub, "/resolutions")).toHaveLength(0);
  });
});

describe("replacing a send of a post that is already out", () => {
  it.each([
    ["en", "This post was already published, so nothing new was sent."],
    ["ar", "هذا المنشور منشور بالفعل، فلم يُرسل شيء جديد."],
  ] as const)(
    "says in %s that the post was already out when replacing made nothing",
    async (locale, words) => {
      const answer = {
        operation_id: OPERATION,
        kind: "supersede",
        new_operation_id: null,
        awaiting_approval: false,
        already_published: true,
      };
      // The sentence is read off the screen, so it is typed in the language shown.
      await open(
        {
          ...answers(held({ ...UNCLEAR_OP, resolutions: [{ kind: "supersede", step_up: false }] })),
          resolve: () => json({ data: answer }),
        },
        locale,
      );
      choose("supersede");
      typeInto("resolve-ack", byId("resolve-ack-sentence")?.textContent ?? "");
      await submit();
      expect(byId("resolve-result")?.textContent).toBe(words);
    },
  );
});

describe("an operation with no choice", () => {
  it("offers nothing to choose for a removal that is only unverified", async () => {
    const odd = held({ kind: "delete", state: "unverified", effect: "possible" });
    await open(answers(odd));
    expect(choiceKinds()).toEqual([]);
    expect(byId("resolve-submit")).toBeNull();
  });
});

describe("the choices that send nothing", () => {
  it.each<[string, string, unknown]>([
    ["publish_late", "publish_late", PAST_DUE],
    ["drop", "drop", PAST_DUE],
    ["dismiss", "dismiss", UNCLEAR],
  ])("%s goes by the ordinary route with no password and no sentence", async (_name, kind, row) => {
    let sent: unknown;
    const { stub } = await open({
      ...answers(row),
      resolve: ({ body, confirmed }) => {
        sent = { body, confirmed };
        return done(kind);
      },
    });
    choose(kind);
    await submit();
    expect(sent).toEqual({ body: { kind }, confirmed: false });
    expect(posts(stub, "/resolutions/confirmed")).toHaveLength(0);
    expect(document.body.querySelector('[name="password"]')).toBeNull();
  });
});

describe("leaving a send unconfirmed", () => {
  // Nothing blocks the channel: only this post waits on it.
  it("says that this post stays blocked and others go on, before and after", async () => {
    await open({ ...answers(UNCLEAR), resolve: () => done("dismiss") });
    choose("dismiss");
    expect(document.body.textContent).toContain("This post stays blocked on this channel");
    await submit();
    expect(document.body.textContent).toContain("This post stays blocked on this channel");
    expect(document.body.textContent).not.toContain("blocked for new posts");
  });
});

const steppedUp = (kind: string) => {
  let verified = false;
  return {
    verifyPassword: () => {
      verified = true;
      return json({ status: true });
    },
    resolve: ({ confirmed }: { confirmed: boolean }) =>
      confirmed && !verified ? refusal("step_up_required", 403, { method: "password" }) : done(kind),
  };
};

describe("the choices that need your password", () => {
  it("It was posted asks for the password, then records it, with the optional link", async () => {
    const { stub } = await open({ ...answers(UNCLEAR), ...steppedUp("attest_published") });
    choose("attest_published");
    typeInto("resolve-permalink", "https://example.test/p/1");
    await submit();
    await confirmPassword();
    const sent = posts(stub, "/resolutions/confirmed");
    expect(sent).toHaveLength(2);
    expect(bodyOf(stub, "POST", "/resolutions/confirmed")).toEqual({
      kind: "attest_published",
      permalink: "https://example.test/p/1",
    });
    expect(byId("resolve-result")?.textContent).toMatch(/Recorded as published/);
  });
});

describe("the choices that need your code", () => {
  it("sends the choice again once the code of a person with two-factor is accepted", async () => {
    let verified = false;
    const { stub } = await open({
      ...answers(UNCLEAR),
      verifyTotp: () => {
        verified = true;
        return json({ user: { email: "a@example.test" } });
      },
      resolve: ({ confirmed }) =>
        confirmed && !verified
          ? refusal("step_up_required", 403, { method: "totp" })
          : done("attest_published"),
    });
    choose("attest_published");
    await submit();
    const code = await vi.waitFor(() => {
      const found = byId("stepup-code");
      if (!found) throw new Error("no code dialog is open");
      return found as HTMLInputElement;
    });
    type(code, "123456");
    click(byId("stepup-submit") as HTMLElement);
    await settle();
    expect(posts(stub, "/resolutions/confirmed")).toHaveLength(2);
    expect(byId("resolve-result")?.textContent).toMatch(/Recorded as published/);
  });
});

describe("the sentence and the link", () => {
  it.each<[string, string, string, unknown]>([
    ["attest_not_executed", "attest_not_executed", ACK_NOT_THERE, UNCLEAR],
    ["supersede", "supersede", ACK_REPLACE, UNCLEAR],
  ])("%s needs the sentence typed exactly, and sends what was typed", async (_name, kind, sentence, row) => {
    const { stub } = await open({ ...answers(row), ...steppedUp(kind) });
    choose(kind);
    expect(dialog()?.textContent).toContain(sentence);
    typeInto("resolve-ack", "I checked");
    await submit();
    expect(posts(stub, "/resolutions")).toHaveLength(0);
    expect(errorOf("resolve-ack")).toMatch(/exactly as shown/);
    typeInto("resolve-ack", sentence);
    await submit();
    await confirmPassword();
    expect(bodyOf(stub, "POST", "/resolutions/confirmed")).toEqual({ kind, ack_text: sentence });
  });
});

describe("confirm removed and a cancelled password step", () => {
  it("confirm removed asks for the password and records it", async () => {
    const { stub } = await open({ ...answers(DELETE_UNKNOWN), ...steppedUp("confirm_removed") });
    choose("confirm_removed");
    await submit();
    await confirmPassword();
    expect(bodyOf(stub, "POST", "/resolutions/confirmed")).toEqual({ kind: "confirm_removed" });
    expect(byId("resolve-result")?.textContent).toMatch(/Recorded as removed/);
  });

  it("says nothing was changed when the password step is cancelled", async () => {
    await open({ ...answers(UNCLEAR), ...steppedUp("attest_published") });
    choose("attest_published");
    await submit();
    const asking = (await stepUpField()).closest('[role="dialog"]');
    click(byText(asking as HTMLElement, "button", "Cancel"));
    await settle();
    expect(byId("resolve-error")?.textContent).toMatch(/needs your password again/);
    expect(byId("resolve-result")).toBeNull();
  });
});

describe("a link that is not https", () => {
  it.each([["ftp://example.test/x"], ["http://example.test/x"], ["not a link"]])(
    "refuses the link %s before any call",
    async (link) => {
      const { stub } = await open({ ...answers(UNCLEAR), ...steppedUp("attest_published") });
      choose("attest_published");
      typeInto("resolve-permalink", link);
      await submit();
      expect(errorOf("resolve-permalink")).toMatch(/starts with https/);
      expect(posts(stub, "/resolutions")).toHaveLength(0);
    },
  );
});

describe("Reschedule before the zone is known", () => {
  it("sends nothing while the zone of the times is still on its way", async () => {
    const workspace = () => new Promise<Response>(() => undefined);
    const { stub } = await open({ ...answers(PAST_DUE), workspace });
    choose("reschedule");
    await settle();
    typeInto("resolve-date", "2026-12-05");
    typeInto("resolve-time", "10:30");
    await submit();
    expect(byId("resolve-submit")?.getAttribute("aria-disabled")).toBe("true");
    expect(posts(stub, "/resolutions")).toHaveLength(0);
  });
});

describe("Reschedule", () => {
  const fill = (date: string, time: string) => {
    typeInto("resolve-date", date);
    typeInto("resolve-time", time);
  };
  const open2 = (api: PostApi = {}) => open({ ...answers(PAST_DUE), ...api });

  it("sends the wall time typed, in the workspace's own zone", async () => {
    const { stub } = await open2({ resolve: () => done("reschedule") });
    choose("reschedule");
    await settle();
    expect(dialog()?.textContent).toMatch(/Egypt|Eastern European/);
    fill("2026-12-05", "10:30");
    await submit();
    expect(bodyOf(stub, "POST", "/resolutions")).toEqual({
      kind: "reschedule",
      local_due: "2026-12-05T10:30",
    });
    expect(byId("resolve-result")?.textContent).toMatch(/Rescheduled/);
  });

  it("sends nothing while the zone of the times cannot be read", async () => {
    const { stub } = await open2({ workspace: () => refusal("internal_error", 500) });
    choose("reschedule");
    await settle();
    fill("2026-12-05", "10:30");
    await submit();
    expect(dialog()?.textContent).toContain("We could not read the time zone of this workspace");
    expect(posts(stub, "/resolutions")).toHaveLength(0);
  });

  it("asks for a date and a time before any call", async () => {
    const { stub } = await open2();
    choose("reschedule");
    await settle();
    await submit();
    expect(errorOf("resolve-time")).toMatch(/Enter a date and a time/);
    expect(posts(stub, "/resolutions")).toHaveLength(0);
  });

  it.each<[string, string, RegExp]>([
    ["local_time_nonexistent", "unprocessable_content", /does not exist on that day/],
    ["in_the_past", "unprocessable_content", /Pick a time in the future/],
  ])("shows %s on the time field and keeps what was typed", async (reason, code, words) => {
    await open2({ resolve: () => refusal(code, 422, { reason }) });
    choose("reschedule");
    await settle();
    fill("2026-03-29", "02:30");
    await submit();
    expect(errorOf("resolve-time")).toMatch(words);
    expect((byId("resolve-time") as HTMLInputElement).value).toBe("02:30");
  });
});

describe("a zone this browser does not know", () => {
  afterEach(() => vi.restoreAllMocks());

  it("a post due in it reads in UTC and says so", async () => {
    forgetZone();
    const due = held(
      {},
      { operation: null, schedule_state: "scheduled", due_at: "2027-12-05T10:00:00.000Z", due_tz: UNKNOWN },
    );
    const { host } = await visit(answers(due));
    expect(host.querySelector('[data-testid="target-meaning"]')?.textContent).toContain("10:00 AM UTC");
  });

  it("refuses a new time in it beside the field and sends nothing", async () => {
    forgetZone();
    const { stub } = await open({
      ...answers(PAST_DUE),
      workspace: () => json({ data: { default_tz: UNKNOWN } }),
    });
    choose("reschedule");
    await settle();
    typeInto("resolve-date", "2027-12-05");
    typeInto("resolve-time", "10:30");
    await submit();
    expect(errorOf("resolve-time")).toContain("Your browser does not know this time zone");
    expect(posts(stub, "/resolutions")).toHaveLength(0);
  });
});

describe("a time that repeats", () => {
  const fill = (date: string, time: string) => {
    typeInto("resolve-date", date);
    typeInto("resolve-time", time);
  };
  const open2 = (api: PostApi = {}) => open({ ...answers(PAST_DUE), ...api });

  it("asks which of two times when the clock repeats, and sends the answer", async () => {
    let calls = 0;
    const { stub } = await open2({
      resolve: ({ body }) => {
        calls += 1;
        return calls === 1
          ? refusal("unprocessable_content", 422, { reason: "local_time_ambiguous" })
          : done((body as { kind: string }).kind);
      },
    });
    choose("reschedule");
    await settle();
    fill("2026-10-25", "01:30");
    await submit();
    expect(errorOf("resolve-time")).toMatch(/happens twice/);
    click(byId("resolve-fold-later")?.querySelector("input") as HTMLElement);
    await submit();
    const second = posts(stub, "/resolutions")[1]?.[1]?.body;
    expect(JSON.parse(String(second))).toEqual({
      kind: "reschedule",
      local_due: "2026-10-25T01:30",
      fold: "later",
    });
  });
});

describe("after the answer", () => {
  it("reads the post again and says what happens next", async () => {
    const { stub } = await open({ ...answers(PAST_DUE), resolve: () => done("drop") });
    choose("drop");
    await submit();
    expect(byId("resolve-result")?.textContent).toMatch(/back to a draft/);
    expect(stub.mock.calls.filter(([url]) => url.endsWith(postId(1))).length).toBeGreaterThan(1);
  });

  it("is busy and ignores a second press while the call runs", async () => {
    let calls = 0;
    const { stub } = await open({
      ...answers(PAST_DUE),
      resolve: () => {
        calls += 1;
        return new Promise<Response>(() => undefined);
      },
    });
    choose("drop");
    const button = byId("resolve-submit") as HTMLElement;
    click(button);
    click(button);
    await settle();
    expect(calls).toBe(1);
    expect(posts(stub, "/resolutions")).toHaveLength(1);
    expect(button.getAttribute("aria-busy")).toBe("true");
  });
});

describe("a refused choice", () => {
  it.each<[string, () => Response, RegExp]>([
    [
      "a channel that is not connected",
      () => refusal("conflict", 409, { reason: "channel_not_connected" }),
      /Reconnect .*Acme Page.* first/,
    ],
    ["a state that moved on", () => refusal("conflict", 409), /changed while you were looking/],
    ["a refused role", () => refusal("forbidden", 403), /Only the author of the post, an admin or the owner/],
    ["a failure", () => refusal("internal_error", 500), /We could not do that/],
  ])("shows %s as a panel with its request id", async (_name, answer, words) => {
    await open({ ...answers(PAST_DUE), resolve: answer });
    choose("drop");
    await submit();
    expect(byId("resolve-error")?.textContent).toMatch(words);
    expect(byId("resolve-error")?.textContent).toContain("req-42");
    expect(byId("resolve-result")).toBeNull();
  });

  it("closes with Cancel and puts focus back on the button that opened it", async () => {
    const { host } = await open(answers(PAST_DUE));
    click(byId("resolve-cancel") as HTMLElement);
    await settle();
    expect(dialog()).toBeNull();
    expect(host.querySelector('[data-testid="action-resolve"]')).not.toBeNull();
  });

  it("shows the link of its evidence as escaped text unless it is a safe address", async () => {
    const evidence = (permalink: string) => [
      {
        kind: "accepted",
        level: "receipt",
        outcome_kind: null,
        permalink,
        observed_at: "2026-11-27T10:00:00.000Z",
      },
    ];
    await open(answers({ ...UNCLEAR, evidence: evidence("javascript:alert(1)") }));
    expect(byId("target-link")?.tagName).not.toBe("A");
    expect(dialog()?.querySelector('a[href^="javascript"]')).toBeNull();
  });
});

const asks = () => refusal("conflict", 409, { reason: "approval_reset_needs_confirm" });
const sent = (call: unknown[]) => JSON.parse(String((call[1] as RequestInit).body)) as object;

describe("a choice that would ask for approval again", () => {
  const fill: Record<string, () => void> = {
    publish_late: () => undefined,
    reschedule: () => {
      typeInto("resolve-date", "2099-01-01");
      typeInto("resolve-time", "10:00");
    },
    supersede: () => typeInto("resolve-ack", ACK_REPLACE),
  };
  const ONCE = "Sent for approval. It goes out once approved.";
  const AT_TIME = "Sent for approval. It goes out at the new time once approved.";

  // [kind, its state, whether the answer says the channel waits, the line shown]
  it.each<[string, unknown, boolean, string]>([
    ["publish_late", PAST_DUE, true, ONCE],
    ["reschedule", PAST_DUE, true, AT_TIME],
    ["supersede", UNCLEAR, true, ONCE],
    ["publish_late", PAST_DUE, false, "Sending it now."],
  ])("asks before %s, then sends it with the confirm (case %#)", async (kind, row, waits, line) => {
    let calls = 0;
    const { stub } = await open({
      ...answers(row),
      resolve: () => (++calls === 1 ? asks() : done(kind, waits)),
    });
    choose(kind);
    await settle();
    fill[kind]?.();
    await submit();
    expect(byId("approval-reset-note")?.textContent).toMatch(/ask for approval again/);
    expect(byId("resolve-error")).toBeNull();
    await submit();
    expect(posts(stub, "/resolutions").map(sent)).toEqual([
      expect.not.objectContaining({ confirm_approval_reset: true }),
      expect.objectContaining({ kind, confirm_approval_reset: true }),
    ]);
    expect(byId("resolve-result")?.textContent).toBe(line);
  });
});

describe("leaving the question about approval", () => {
  it("drops the question when the choice changes, and sends no confirm", async () => {
    let calls = 0;
    const { stub } = await open({
      ...answers(PAST_DUE),
      resolve: () => (++calls === 1 ? asks() : done("drop")),
    });
    choose("publish_late");
    await submit();
    choose("drop");
    await settle();
    expect(byId("approval-reset-note")).toBeNull();
    await submit();
    expect(posts(stub, "/resolutions").map(sent).at(-1)).toEqual({ kind: "drop" });
  });

  it("sends nothing and forgets the confirm after Cancel on the question", async () => {
    const { stub } = await open({ ...answers(PAST_DUE), resolve: asks });
    choose("publish_late");
    await submit();
    click(byId("approval-reset-cancel") as HTMLElement);
    await settle();
    expect(byId("approval-reset-note")).toBeNull();
    expect(document.activeElement).toBe(byId("resolve-submit"));
    expect(posts(stub, "/resolutions")).toHaveLength(1);
    await submit();
    expect(posts(stub, "/resolutions").map(sent).at(-1)).toEqual({ kind: "publish_late" });
  });
});

describe("the link field shows an example", () => {
  it("names a post address before anything is typed", async () => {
    await open(answers(UNCLEAR));
    choose("attest_published");
    expect((byId("resolve-permalink") as HTMLInputElement).placeholder).toBe("https://example.com/p/123");
  });
});
