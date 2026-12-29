import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  byText,
  click,
  closeApp,
  confirmPassword,
  json,
  openApp,
  pageOf,
  refusal,
  settle,
  stepUpField,
  stubApi,
  type,
  WORKSPACES,
} from "../../../../test/support/app";

// The command line login page: a person types the code from their terminal, sees who asks and what, and nothing is
// sent until they press a button.
const REQUEST = {
  app_name: "Shoutory CLI",
  requested_at: "2026-12-22T10:00:00.000Z",
  address: "203.0.113.7",
  scopes: ["posts:read", "offline_access"],
  reached: [] as unknown[],
};
const REACHED = { workspace_id: "w1", name: "Acme One", mode: "supervised", daily_post_cap: 7 };
const LOOKUP = "/api/auth/device/lookup";
const APPROVE = "/api/auth/device/approve";
const DENY = "/api/auth/device/deny";

type Call = { path: string; body: unknown };
type Answer = () => Response | Promise<Response>;
interface Setup {
  asked?: Partial<typeof REQUEST>;
  lookup?: Answer;
  approve?: Answer;
  deny?: Answer;
  workspaces?: Answer;
  verifyPassword?: Answer;
}

function stub(setup: Setup = {}) {
  stubApi({
    workspaces: setup.workspaces ?? pageOf(WORKSPACES.slice(0, 2)),
    ...(setup.verifyPassword ? { verifyPassword: setup.verifyPassword } : {}),
  });
  const answers: Record<string, Answer> = {
    [LOOKUP]: setup.lookup ?? (() => json({ data: { ...REQUEST, ...setup.asked } })),
    [APPROVE]: setup.approve ?? (() => json({ data: { approved: true } })),
    [DENY]: setup.deny ?? (() => json({ data: { denied: true } })),
  };
  const calls: Call[] = [];
  const inner = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      const answer = answers[new URL(path, "http://same-origin.invalid").pathname];
      if (!answer) return inner(path, init);
      calls.push({ path, body: JSON.parse(String(init?.body)) });
      return Promise.resolve(answer());
    }),
  );
  return calls;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  closeApp();
});

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const textOf = (id: string) => byId(id)?.textContent ?? "";
const isHeld = (id: string) => byId(id)?.getAttribute("aria-disabled") === "true";
const press = async (id: string) => {
  click(byId(id) as HTMLElement);
  await settle();
};
const enter = async (code = "bcdf-ghjk") => {
  type(byId("device-code") as HTMLInputElement, code);
  await press("device-continue");
};
const choose = async (workspace: string) => {
  click(byId(`device-workspace-${workspace}`)?.querySelector("input") as HTMLInputElement);
  await settle();
};
const heading = () => document.querySelector("h1")?.textContent;
const alertText = () => document.querySelector('main [role="alert"]')?.textContent ?? "";
const open = async (setup: Setup = {}, locale: "en" | "ar" = "en") => {
  const calls = stub(setup);
  await openApp("/device", locale);
  return calls;
};

describe("asking for the code", () => {
  it("sends nothing on load and takes no code from the address", async () => {
    const calls = stub();
    await openApp("/device?user_code=BCDFGHJK");
    expect((byId("device-code") as HTMLInputElement).value).toBe("");
    expect((byId("device-code") as HTMLInputElement).dir).toBe("ltr");
    expect(calls).toEqual([]);
  });

  it.each(["bcdf-ghjk", "BCDFGHJK", " bcdfghjk "])("takes the code as typed: %s", async (typed) => {
    const calls = await open();
    await enter(typed);
    expect(calls).toEqual([{ path: LOOKUP, body: { user_code: typed } }]);
    expect(textOf("device-user-code")).toBe("BCDF-GHJK");
  });

  it.each([
    ["not_found", 404, "This code cannot be used"],
    ["too_many_requests", 429, "Too many tries"],
    ["internal_error", 500, "We could not check the code"],
  ])("explains a %s answer and keeps the field", async (code, status, words) => {
    await open({ lookup: () => refusal(code, status) });
    await enter();
    expect(alertText()).toContain(words);
    expect(byId("device-code")).not.toBeNull();
    expect(byId("device-approve")).toBeNull();
  });
});

const whyHeld = (id: string) =>
  document.getElementById(byId(id)?.getAttribute("aria-describedby") ?? "")?.textContent;
const goOffline = () => act(async () => void window.dispatchEvent(new Event("offline")));
const OFFLINE = "You are offline. This needs the server.";

describe("a button that cannot be pressed", () => {
  it("sends nothing while offline, and says why", async () => {
    const calls = await open();
    type(byId("device-code") as HTMLInputElement, "bcdf-ghjk");
    await goOffline();
    await press("device-continue");
    expect([isHeld("device-continue"), whyHeld("device-continue")]).toEqual([true, OFFLINE]);
    expect(calls).toEqual([]);
  });

  it("says why neither decision can be sent while offline", async () => {
    const calls = await open();
    await enter();
    await goOffline();
    await press("device-deny");
    expect([whyHeld("device-approve"), whyHeld("device-deny")]).toEqual([OFFLINE, OFFLINE]);
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["an empty code", "device-continue", "Type the code first.", pageOf(WORKSPACES.slice(0, 2))],
    ["no workspace picked", "device-approve", "Choose a workspace first.", pageOf(WORKSPACES.slice(0, 2))],
    ["no workspace at all", "device-approve", "There is no workspace to connect.", pageOf([])],
  ])("says why with %s", async (_what, button, words, workspaces) => {
    await open({ workspaces });
    if (button !== "device-continue") await enter();
    expect([isHeld(button), whyHeld(button)]).toEqual([true, words]);
  });
});

describe("while the code is looked up", () => {
  it("shows that it is loading, and not yet who asks", async () => {
    await open({ lookup: () => new Promise<Response>(() => undefined) });
    await enter();
    expect(byId("device-continue")?.getAttribute("aria-busy")).toBe("true");
    // The shape and its label arrive together after a short quiet time.
    await vi.waitFor(() =>
      expect(document.querySelector('form [role="status"]')?.textContent).toBe("Loading"),
    );
    expect(byId("device-approve")).toBeNull();
  });
});

describe("what the person is shown", () => {
  it("names the app, the account, when and from where, and warns about a code someone sent", async () => {
    await open();
    await enter();
    expect(heading()).toBe("An app is asking to use your account");
    expect(textOf("device-app")).toBe("Shoutory CLI");
    expect(textOf("device-account")).toContain("person@example.test");
    expect(byId("device-request")?.querySelector("time")?.dateTime).toBe(REQUEST.requested_at);
    expect(textOf("device-request")).toContain("203.0.113.7");
    expect(textOf("device-warning")).toContain("Never approve a code someone sent you.");
    expect(textOf("device-scopes")).toBe("Read postsStay connected until you remove it");
    expect(byId("device-delete-note")).toBeNull();
    expect(byId("device-remove-later")?.querySelector("a")?.getAttribute("href")).toBe(
      "/account/connected-apps",
    );
  });

  it("marks deleting and says the password is asked again", async () => {
    await open({ asked: { scopes: ["posts:read", "posts:delete"] } });
    await enter();
    expect(byId("device-scopes")?.querySelector("strong")?.textContent).toBe(
      "Delete posts, published ones included",
    );
    expect(textOf("device-delete-note")).toContain("confirm your password");
  });

  it("shows the policy of each chosen workspace, the default when it has none", async () => {
    await open({ asked: { reached: [REACHED] } });
    await enter();
    expect(textOf("device-reached")).toContain("Acme One");
    expect(byId("device-policy-w1")?.dataset.mode).toBe("supervised");
    await choose("w2");
    expect(byId("device-policy-w2")?.dataset.mode).toBe("bounded");
    expect(textOf("device-policy-w2")).toContain("Up to 3 posts a day");
    await choose("w1");
    expect(byId("device-reached")).toBeNull();
    expect(textOf("device-policy-w1")).toContain("Up to 7 posts a day");
  });
});

describe("what the device page says of publishing", () => {
  it.each([
    [["posts:read", "posts:schedule"], true],
    [["posts:read", "posts:create"], false],
  ])("says a new app publishes directly for %j: %s", async (scopes, said) => {
    await open({ asked: { scopes } });
    await enter();
    await choose("w2");
    expect(textOf("device-policy-w2").includes("publishes directly")).toBe(said);
    expect(textOf("device-policy-w2")).toContain("Up to 3 posts a day");
  });
});

const WAITS = "Posts sent from this command line wait for approval first.";

describe("a workspace whose posts from the terminal wait", () => {
  it.each([
    ["the command line", ["cli"], true],
    ["AI assistants only", ["mcp"], false],
  ])("says the terminal login's posts wait where they do: %s is covered", async (_name, origins, waits) => {
    const rows = WORKSPACES.slice(0, 2).map((one) => ({ ...one, app_approval_origins: origins }));
    await open({
      asked: { scopes: ["posts:schedule"], reached: [{ ...REACHED, mode: "bounded" }] },
      workspaces: pageOf(rows),
    });
    await enter();
    await choose("w2");
    for (const id of ["device-policy-w1", "device-policy-w2"]) {
      expect(textOf(id).includes(WAITS)).toBe(waits);
      expect(textOf(id).includes("publishes directly")).toBe(!waits);
    }
  });
});

const LONG = "x".repeat(120);

describe("very long names", () => {
  it("may break an app name, an address and a workspace name, so nothing runs off a phone", async () => {
    await open({
      asked: { app_name: LONG, address: LONG, reached: [{ ...REACHED, name: LONG }] },
    });
    await enter();
    const holders = [
      byId("device-app"),
      byId("device-account"),
      byId("device-request"),
      byId("device-policy-w1"),
    ];
    for (const holder of holders) expect(holder?.className).toContain("break-words");
  });
});

describe("what choosing a workspace means", () => {
  it("says on a picked workspace approved before that this choice replaces what it may do", async () => {
    await open({ asked: { reached: [REACHED] } });
    await enter();
    await choose("w1");
    await choose("w2");
    expect(textOf("device-policy-w1")).toContain(
      "You approved it before. This choice replaces what every terminal login may do there.",
    );
    expect(textOf("device-policy-w2")).not.toContain("approved it before");
  });

  it("tells a supervised app's limit without saying it may only write drafts", async () => {
    await open({ asked: { reached: [REACHED] } });
    await enter();
    const line = textOf("device-policy-w1");
    expect(line).toBe(
      "Acme OneA person approves before this app publishes anything" +
        "It can create drafts and schedule posts, but nothing is published until a person approves it. " +
        "Up to 7 posts a day.",
    );
  });

  it.each([
    ["en", "bounded", 1, "Up to 1 post a day."],
    ["en", "supervised", 1, "Up to 1 post a day."],
    ["ar", "bounded", 2, "حتى منشورين يوميًا."],
    ["ar", "supervised", 2, "حتى منشورين في اليوم."],
  ] as const)("counts the limit in %s for a %s app with %i", async (locale, mode, cap, words) => {
    await open({ asked: { reached: [{ ...REACHED, mode, daily_post_cap: cap }] } }, locale);
    await enter();
    expect(textOf("device-policy-w1")).toContain(words);
  });

  it("says that a post may still wait for approval", async () => {
    await open({ workspaces: pageOf(WORKSPACES.slice(0, 1)) });
    await enter();
    expect(textOf("device-may-wait")).toBe(
      "Posts may still wait for approval under the workspace's rules. A post over the daily limit waits for an Owner or an Admin.",
    );
  });

  it("is in Arabic with the code still left to right", async () => {
    await open({}, "ar");
    await enter();
    expect(heading()).toMatch(/[؀-ۿ]/);
    expect(byId("device-user-code")?.getAttribute("dir")).toBe("ltr");
  });
});

describe("deciding", () => {
  it("preselects nothing among several and approves what was chosen", async () => {
    const calls = await open();
    await enter();
    expect(isHeld("device-approve")).toBe(true);
    await press("device-approve");
    expect(calls).toHaveLength(1);
    await choose("w2");
    await press("device-approve");
    expect(calls.at(-1)).toEqual({ path: APPROVE, body: { user_code: "bcdf-ghjk", workspace_ids: ["w2"] } });
    expect(textOf("device-done")).toContain("Return to your terminal");
  });

  it("says nothing of success before the server answers", async () => {
    const calls = await open({
      workspaces: pageOf(WORKSPACES.slice(0, 1)),
      approve: () => new Promise<Response>(() => undefined),
    });
    await enter();
    await press("device-approve");
    await press("device-deny");
    expect(calls.map((call) => call.path)).toEqual([LOOKUP, APPROVE]);
    expect(byId("device-approve")?.getAttribute("aria-busy")).toBe("true");
    expect(byId("device-done")).toBeNull();
  });

  it("denies without a workspace", async () => {
    const calls = await open();
    await enter();
    await press("device-deny");
    expect(calls.at(-1)).toEqual({ path: DENY, body: { user_code: "bcdf-ghjk" } });
    expect(textOf("device-done")).toContain("Nothing was shared");
  });
});

describe("where focus goes after a decision", () => {
  it.each([
    ["device-approve", "You approved the login"],
    ["device-deny", "You denied the login"],
  ])("gives the answer to %s a title of its own, and moves focus to it", async (button, title) => {
    await open({ workspaces: pageOf(WORKSPACES.slice(0, 1)) });
    await enter();
    await press(button);
    expect(heading()).toBe(title);
    expect(document.activeElement).toBe(document.querySelector("h1"));
  });

  it("keeps focus on the error when a refused approval sends the person back to the code", async () => {
    await open({ workspaces: pageOf(WORKSPACES.slice(0, 1)), approve: () => refusal("not_found", 404) });
    await enter();
    await press("device-approve");
    expect(byId("device-code")).not.toBeNull();
    expect(document.activeElement?.closest('[role="alert"]')).not.toBeNull();
  });
});

describe("deciding with nothing to share, or a password to confirm", () => {
  it("can only deny when there is no workspace to connect", async () => {
    await open({ workspaces: pageOf([]) });
    await enter();
    expect(byId("device-no-workspace")).not.toBeNull();
    expect(isHeld("device-approve")).toBe(true);
    expect(isHeld("device-deny")).toBe(false);
  });

  it("asks for the password when deleting is asked, then approves", async () => {
    let verified = false;
    const calls = await open({
      workspaces: pageOf(WORKSPACES.slice(0, 1)),
      asked: { scopes: ["posts:delete"] },
      approve: () => (verified ? json({ data: { approved: true } }) : refusal("step_up_required", 403)),
      verifyPassword: () => {
        verified = true;
        return json({ status: true });
      },
    });
    await enter();
    await press("device-approve");
    await confirmPassword();
    expect(calls.filter((call) => call.path === APPROVE)).toHaveLength(2);
    expect(byId("device-done")).not.toBeNull();
  });
});

const approveWith = async (approve: Answer, member = 1, locale: "en" | "ar" = "en") => {
  await open({ workspaces: pageOf(WORKSPACES.slice(0, member)), approve }, locale);
  await enter();
  if (member > 1) await choose("w1");
  await press("device-approve");
  expect(byId("device-done")).toBeNull();
};

describe("an approval that may not allow deleting", () => {
  it.each([
    ["en", 2, "Untick those workspaces, deny this request", true],
    ["en", 1, "Nothing was shared. Deny this request", false],
    ["ar", 1, "لم يُشارَك أي شيء. ارفض هذا الطلب", false],
  ] as const)(
    "says in %s, with %i to choose from, where deleting cannot be allowed and what can be done",
    async (locale, member, words, unticks) => {
      const error = { code: "forbidden", message: "x", details: { workspaces: ["w1"] } };
      await approveWith(() => json({ error }, 403), member, locale);
      expect(alertText()).toContain("Acme One");
      expect(alertText()).toContain(words);
      expect(/Untick|ألغِ تحديد/.test(alertText())).toBe(unticks);
      expect(alertText()).toContain("--allow-delete");
    },
  );
});

describe("a decision that does not go through", () => {
  it("goes back to the code when the code is no longer good", async () => {
    await approveWith(() => refusal("not_found", 404));
    expect(alertText()).toContain("This code cannot be used");
    expect(byId("device-code")).not.toBeNull();
  });

  it("does not say nothing was shared when an approval's answer was lost and the code is gone", async () => {
    const answers: Answer[] = [
      () => Promise.reject(new TypeError("offline")),
      () => refusal("not_found", 404),
    ];
    await approveWith(() => (answers.shift() as Answer)());
    await press("device-approve");
    expect(alertText()).toContain("If you already approved it, check your terminal or Connected apps.");
    expect(alertText()).not.toContain("Nothing was shared");
  });

  it.each([
    [
      "a lost answer",
      () => Promise.reject(new TypeError("offline")),
      "Check your terminal or Connected apps",
    ],
    ["a server error", () => refusal("internal_error", 500), "Check your terminal or Connected apps"],
    ["too many tries", () => refusal("too_many_requests", 429), "Too many tries"],
  ] as const)("says so after %s", async (_what, approve, words) => {
    await approveWith(approve);
    expect(alertText()).toContain(words);
  });

  it("a cancelled password check approves nothing", async () => {
    await approveWith(() => refusal("step_up_required", 403));
    await stepUpField();
    click(byText(document.body, '[role="dialog"] button', "Cancel"));
    await settle();
    expect(alertText()).toContain(
      "Nothing was changed. Do it again and enter your password or sign-in code.",
    );
    expect(byId("device-done")).toBeNull();
  });
});
