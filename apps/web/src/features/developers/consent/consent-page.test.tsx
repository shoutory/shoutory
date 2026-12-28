import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  click,
  closeApp,
  confirmPassword,
  json,
  openApp,
  pageOf,
  refusal,
  settle,
  stubApi,
  WORKSPACES,
} from "../../../../test/support/app";
import { loadReasonWords } from "../../../i18n/reason-words";

// The first screen in Arabic waits for the Arabic words of a refusal, later than the helper that opens it looks.
beforeAll(() => loadReasonWords("ar"));

// The consent screen: the app is named and labelled, the scopes are in plain words, nothing is sent until a person
// presses a button, and an invalid or expired request is explained without any redirect.
const signed = (resource: string) =>
  `response_type=code&client_id=app-1&scope=posts%3Aread+offline_access&resource=${encodeURIComponent(`https://app.example.test${resource}`)}&exp=4102444800&sig=abc`;
const QUERY = signed("/mcp");
const CALLBACK = "https://client.example.test/callback?code=code-1&iss=https%3A%2F%2Fapp.example.test";
const DISPLAY = {
  client_id: "app-1",
  name: "Claude Desktop",
  publisher_host: "claude.example.test",
  redirect_host: "client.example.test",
  redirect_local: false,
  verified: false,
  scopes: ["posts:read", "offline_access"],
  reached: [] as unknown[],
};

type Call = { path: string; body: unknown };
interface Setup {
  display?: () => Response;
  consent?: () => Response;
  workspaces?: () => Response;
  verifyPassword?: () => Response;
}

function stub(setup: Setup = {}) {
  stubApi({
    workspaces: setup.workspaces ?? pageOf(WORKSPACES),
    ...(setup.verifyPassword ? { verifyPassword: setup.verifyPassword } : {}),
  });
  const calls: Call[] = [];
  const inner = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      const { pathname } = new URL(path, "http://same-origin.invalid");
      if (pathname === "/api/oauth/client-display") {
        calls.push({ path, body: undefined });
        return Promise.resolve((setup.display ?? (() => json({ data: DISPLAY })))());
      }
      if (pathname === "/api/auth/oauth2/consent") {
        calls.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        return Promise.resolve((setup.consent ?? (() => json({ url: CALLBACK })))());
      }
      return inner(path, init);
    }),
  );
  return calls;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  closeApp();
});

const spyAssign = () => vi.spyOn(window.location, "assign").mockImplementation(() => undefined);
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const open = (query = QUERY, locale: "en" | "ar" = "en") => openApp(`/oauth/consent?${query}`, locale);
const isHeld = (id: string) => byId(id)?.getAttribute("aria-disabled") === "true";

describe("the consent screen", () => {
  it("names the app, its publisher and that it is not verified, and lists the scopes in plain words", async () => {
    stub();
    const { host } = await open();
    expect(host.querySelector("h1")?.textContent).toBe("Allow Claude Desktop to use Shoutory for you?");
    expect(byId("consent-publisher")?.textContent).toContain("Published by claude.example.test");
    expect(byId("consent-unverified")?.textContent).toContain("Not verified");
    expect(byId("consent-scopes")?.textContent).toBe("Read postsStay connected until you remove it");
  });
});

describe("where the app is sent back to", () => {
  it.each([
    ["en", "client.example.test", false, "It sends you back to client.example.test"],
    ["en", "127.0.0.1", true, "It runs on your own computer."],
    ["en", "anysphere.cursor-mcp", true, "It runs on your own computer."],
    ["en", null, true, "It runs on your own computer."],
    ["ar", "claude.ai", true, "يعمل على جهازك"],
  ] as const)(
    "says in %s where the app is sent back to: %s, on this computer: %s",
    async (locale, redirectHost, local, words) => {
      stub({
        display: () => json({ data: { ...DISPLAY, redirect_host: redirectHost, redirect_local: local } }),
      });
      await open(QUERY, locale);
      expect(byId("consent-callback")?.textContent).toContain(words);
    },
  );

  it("says nothing of a callback host when the answer has none", async () => {
    stub({ display: () => json({ data: { ...DISPLAY, redirect_host: null } }) });
    await open();
    expect(byId("consent-callback")).toBeNull();
  });
});

describe("what the consent screen sends", () => {
  it("sends nothing until a button is pressed, then sends the signed request and the chosen workspaces only", async () => {
    const calls = stub();
    const assign = spyAssign();
    await open();
    expect(calls.filter((call) => call.path.includes("consent"))).toEqual([]);
    expect(isHeld("consent-allow")).toBe(true);
    click(byId("consent-workspace-w2") as HTMLElement);
    await settle();
    expect(isHeld("consent-allow")).toBe(false);
    click(byId("consent-allow") as HTMLElement);
    await settle();
    const sent = calls.find((call) => call.path === "/api/auth/oauth2/consent");
    expect(sent?.body).toEqual({ accept: true, oauth_query: QUERY, workspace_ids: ["w2"] });
    expect(assign).toHaveBeenCalledWith(CALLBACK);
  });

  it("Deny sends no workspace and follows the answer", async () => {
    const calls = stub();
    const assign = spyAssign();
    await open();
    expect(isHeld("consent-deny")).toBe(false);
    click(byId("consent-deny") as HTMLElement);
    await settle();
    expect(calls.find((call) => call.path === "/api/auth/oauth2/consent")?.body).toEqual({
      accept: false,
      oauth_query: QUERY,
    });
    expect(assign).toHaveBeenCalledTimes(1);
  });
});

describe("what the scopes of an agent mean", () => {
  it.each([
    [["posts:read"], false, false],
    [["posts:read", "posts:schedule"], true, false],
    // The right to decide is not given until its box is ticked, so nothing is promised of it yet.
    [["posts:read", "approvals:decide"], false, false],
    // Deleting is not writing: nothing is said of a daily limit, approval or direct publishing.
    [["posts:read", "posts:delete"], false, false],
  ])("says what a daily limit and the right to decide mean only for %j", async (scopes, limit, decide) => {
    stub({ display: () => json({ data: { ...DISPLAY, scopes } }) });
    await open();
    expect([byId("consent-limit") !== null, byId("consent-decide") !== null]).toEqual([limit, decide]);
  });
});

describe("what the consent screen says of publishing", () => {
  // A first policy allows drafts and scheduling, so an app that may only send at once publishes nothing by itself.
  it.each([
    [["posts:read", "posts:schedule"], true],
    [["posts:read", "posts:create", "posts:schedule"], true],
    [["posts:read", "posts:create"], false],
  ])("says an app publishes directly for %j: %s", async (scopes, said) => {
    stub({ display: () => json({ data: { ...DISPLAY, scopes } }), workspaces: pageOf([WORKSPACES[0]]) });
    const { host } = await open();
    expect(host.textContent?.includes("publishes directly, within its daily limit")).toBe(said);
  });
});

describe("the consent screen for different people", () => {
  it("a person with one workspace sees no chooser and shares that workspace", async () => {
    const calls = stub({ workspaces: pageOf([WORKSPACES[0]]) });
    spyAssign();
    await open();
    expect(byId("consent-one-workspace")?.textContent).toBe("Workspace: Acme One");
    click(byId("consent-allow") as HTMLElement);
    await settle();
    expect(calls.at(-1)?.body).toMatchObject({ workspace_ids: ["w1"] });
  });

  it("a person with no workspace can only deny", async () => {
    stub({ workspaces: pageOf([]) });
    await open();
    expect(byId("consent-no-workspace")).not.toBeNull();
    expect(isHeld("consent-allow")).toBe(true);
    expect(isHeld("consent-deny")).toBe(false);
  });

  it("a refused approval stays on the page with the reason, and follows nothing", async () => {
    stub({ consent: () => refusal("validation_failed", 400) });
    const assign = spyAssign();
    const { host } = await open();
    click(byId("consent-workspace-w1") as HTMLElement);
    click(byId("consent-allow") as HTMLElement);
    await settle();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("The connection was not made");
    expect(assign).not.toHaveBeenCalled();
  });

  it.each([
    ["a script address", "javascript:alert(1)"],
    ["a data address", "data:text/html,x"],
    ["no address", "not an address"],
  ])("never follows %s from the answer", async (_name, url) => {
    stub({ consent: () => json({ url }) });
    const assign = spyAssign();
    const { host } = await open();
    click(byId("consent-workspace-w1") as HTMLElement);
    click(byId("consent-allow") as HTMLElement);
    await settle();
    expect(assign).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
  });
});

describe("an app that may delete posts", () => {
  const BARRED_EN = "Only an Owner or an Admin can allow deleting posts";
  const BARRED_AR = "لا يسمح بحذف المنشورات إلا المالك أو المدير";

  it.each([
    [
      "en",
      2,
      [BARRED_EN, "You are neither in: \u2068Acme One\u2069.", "Untick those workspaces or deny"],
      true,
    ],
    ["ar", 2, [BARRED_AR, "Acme One", "ألغِ تحديد تلك المساحات"], true],
    ["en", 1, [BARRED_EN, "Acme One", "Nothing was shared. Deny this request."], false],
    ["ar", 1, [BARRED_AR, "Acme One", "لم يُشارَك أي شيء. ارفض هذا الطلب."], false],
  ] as const)(
    "says in %s, with %i to choose from, who may allow deleting and where this person is not one",
    async (locale, member, words, unticks) => {
      const error = { code: "forbidden", message: "x", details: { workspaces: ["w1"] } };
      stub({ consent: () => json({ error }, 403), workspaces: pageOf(WORKSPACES.slice(0, member)) });
      const { host } = await open(QUERY, locale);
      if (member > 1) click(byId("consent-workspace-w1") as HTMLElement);
      click(byId("consent-allow") as HTMLElement);
      await settle();
      const alert = host.querySelector('[role="alert"]')?.textContent ?? "";
      for (const part of words) expect(alert).toContain(part);
      expect(/Untick|ألغِ تحديد/.test(alert)).toBe(unticks);
      expect(alert).not.toContain("--allow-delete");
    },
  );

  it("asks for the password when the server wants a fresh sign-in, then goes on", async () => {
    let verified = false;
    const calls = stub({
      consent: () => (verified ? json({ url: CALLBACK }) : refusal("step_up_required", 403)),
      verifyPassword: () => {
        verified = true;
        return json({ status: true });
      },
    });
    const assign = spyAssign();
    await open();
    click(byId("consent-workspace-w1") as HTMLElement);
    click(byId("consent-allow") as HTMLElement);
    await settle();
    await confirmPassword();
    expect(calls.filter((call) => call.path === "/api/auth/oauth2/consent")).toHaveLength(2);
    expect(assign).toHaveBeenCalledWith(CALLBACK);
  });
});

describe("an invalid request", () => {
  it.each([
    ["has no signature", "client_id=app-1&scope=posts%3Aread", undefined, 0],
    ["names an unknown app", QUERY, () => refusal("not_found", 404), 1],
    ["fails its signature or has expired", QUERY, () => json({ data: { ...DISPLAY, scopes: null } }), 1],
  ])("that %s is explained, with no buttons and no address echoed", async (_name, query, display, reads) => {
    const calls = stub(display ? { display } : {});
    const { host } = await open(query);
    expect(host.querySelector("h1")?.textContent).toBe("This request cannot be used");
    expect(byId("consent-allow")).toBeNull();
    expect(host.textContent).not.toContain("redirect");
    expect(calls).toHaveLength(reads);
  });
});

const DECIDE_WORDS = "Approve or reject posts that wait for approval";
const decideBox = () => byId("consent-decide-box")?.querySelector<HTMLInputElement>("input") ?? null;
const asking = (scopes: string[]) => () => json({ data: { ...DISPLAY, scopes } });
const neverText = () => byId("consent-never")?.textContent ?? "";

describe("the box for deciding approvals", () => {
  const scopes = ["posts:read", "approvals:decide"];

  it("is shown only when the app asks, and starts empty", async () => {
    stub({ display: asking(scopes) });
    await open();
    expect(decideBox()?.checked).toBe(false);
    closeApp();
    stub();
    await open();
    expect(decideBox()).toBeNull();
  });

  it.each([
    ["left empty", false],
    ["ticked", true],
  ])("sends the right to decide only when %s says so", async (_name, ticked) => {
    const calls = stub({ display: asking(scopes), workspaces: pageOf([WORKSPACES[0]]) });
    spyAssign();
    await open();
    expect(decideBox()).not.toBeNull();
    if (ticked) click(decideBox() as HTMLElement);
    await settle();
    click(byId("consent-allow") as HTMLElement);
    await settle();
    const sent = calls.at(-1)?.body as { decide_approvals?: boolean } | undefined;
    expect(sent?.decide_approvals === true).toBe(ticked);
  });

  it("changes what the app will and will not do", async () => {
    stub({ display: asking(scopes) });
    await open();
    expect(byId("consent-scopes")?.textContent).not.toContain(DECIDE_WORDS);
    expect(neverText()).toContain("Approve or reject posts");
    expect(byId("consent-decide")).toBeNull();
    click(decideBox() as HTMLElement);
    await settle();
    expect(byId("consent-scopes")?.textContent).toContain(DECIDE_WORDS);
    expect(neverText()).not.toContain("Approve or reject posts");
    expect(byId("consent-decide")?.textContent).toContain("It can approve or reject posts");
  });
});

describe("what the app will not do", () => {
  it.each([
    [["posts:read"], ["It will not", "Delete posts", "Connect or disconnect channels"], []],
    [["posts:read", "channels:manage"], ["Delete posts"], ["Connect or disconnect channels"]],
    [["posts:read", "posts:delete"], ["only once an Owner or Admin allows deleting for it under Agents"], []],
  ])("follows what %j gives", async (scopes, said, unsaid) => {
    stub({ display: asking(scopes) });
    await open();
    for (const words of said) expect(neverText()).toContain(words);
    for (const words of unsaid) expect(neverText()).not.toContain(words);
  });

  it("is said in Arabic", async () => {
    stub();
    await open(QUERY, "ar");
    for (const words of [
      "لن يستطيع",
      "حذف المنشورات",
      "ربط القنوات وفصلها",
      "الموافقة على المنشورات أو رفضها",
    ])
      expect(neverText()).toContain(words);
  });
});

const NEEDS = "Posts from this app wait for approval first, because your account in this workspace needs it.";
const DIRECT = "This agent publishes directly, within its daily limit";
const CAP = "Over the cap, posts wait for a person instead of failing.";
const two = (marked: readonly string[]) =>
  pageOf(
    WORKSPACES.slice(0, 2).map((one) => ({
      ...one,
      app_approval_origins: marked.includes(one.id) ? ["api", "mcp", "cli"] : [],
    })),
  );
const writer = asking(["posts:read", "posts:schedule"]);
const pageText = () => document.body.textContent ?? "";

describe("a workspace where this person's posts need approval", () => {
  it.each([
    ["no policy at all", [], "/mcp", false],
    ["a policy for the command line only", ["cli"], "/mcp", false],
    ["a policy for AI assistants", ["mcp"], "/mcp", true],
    ["a policy for AI assistants, asked for the API", ["mcp"], "/api/v1", false],
  ])(
    "says an app's posts wait only where the app's way of sending is covered: %s",
    async (_name, origins, resource, waits) => {
      const one = { ...WORKSPACES[0], app_approval_origins: origins };
      stub({ display: writer, workspaces: pageOf([one]) });
      await open(signed(resource));
      expect([pageText().includes(NEEDS), pageText().includes(DIRECT)]).toEqual([waits, !waits]);
    },
  );
});

describe("an app that already has a limit in a workspace", () => {
  const EXISTING = { workspace_id: "w1", name: "Acme One", mode: "bounded", daily_post_cap: 8 };
  const reaching = (row: object) => () =>
    json({ data: { ...DISPLAY, scopes: ["posts:schedule"], reached: [row] } });

  it.each([
    ["en", EXISTING, "This app already has a limit here: 8 posts a day.", true],
    [
      "en",
      { ...EXISTING, mode: "supervised" },
      "A person approves before this app publishes anything",
      false,
    ],
    ["ar", { ...EXISTING, daily_post_cap: 2 }, "لهذا التطبيق حدّ محدد هنا: منشوران في اليوم.", true],
  ] as const)(
    "shows in %s the mode and daily cap the app already has: %j",
    async (locale, row, words, direct) => {
      stub({ display: reaching(row), workspaces: pageOf([WORKSPACES[0]]) });
      await open(QUERY, locale);
      expect(pageText()).toContain(words);
      expect(byId("consent-limit")).toBeNull();
      if (locale === "en") expect(pageText().includes(DIRECT)).toBe(direct);
    },
  );
});

describe("choosing among workspaces where posts need approval", () => {
  it("says so under that workspace only, and promises direct publishing only without it", async () => {
    stub({ display: writer, workspaces: two(["w1"]) });
    await open();
    const label = (id: string) => byId(`consent-workspace-${id}`)?.textContent ?? "";
    expect([label("w1").includes(NEEDS), label("w2").includes(NEEDS)]).toEqual([true, false]);
    click(byId("consent-workspace-w2") as HTMLElement);
    await settle();
    expect([pageText().includes(DIRECT), pageText().includes(CAP)]).toEqual([true, true]);
    click(byId("consent-workspace-w1") as HTMLElement);
    await settle();
    expect([pageText().includes(DIRECT), pageText().includes(CAP)]).toEqual([false, false]);
  });

  it.each([
    ["none needs approval", []],
    ["one needs approval", ["w1"]],
  ])("says nothing of publishing to an app that cannot write, where %s", async (_name, marked) => {
    stub({ workspaces: two(marked) });
    await open();
    click(byId("consent-workspace-w1") as HTMLElement);
    await settle();
    expect([pageText().includes(DIRECT), pageText().includes(NEEDS)]).toEqual([false, false]);
  });

  it.each([
    ["en", NEEDS],
    ["ar", "تنتظر منشورات هذا التطبيق الموافقة أولًا، لأن حسابك في مساحة العمل هذه يحتاج إليها."],
  ] as const)("says it in %s to a person with one workspace", async (locale, words) => {
    stub({ display: writer, workspaces: pageOf([{ ...WORKSPACES[0], app_approval_origins: ["mcp"] }]) });
    await open(QUERY, locale);
    expect(pageText()).toContain(words);
  });
});

describe("in Arabic", () => {
  it("shows the screen in Arabic with the app name isolated", async () => {
    stub();
    const { host } = await open(QUERY, "ar");
    expect(host.querySelector("h1")?.textContent).toContain("Claude Desktop");
    expect(host.querySelector("h1")?.textContent).toContain("هل تسمح");
    expect(byId("consent-allow")?.textContent).toBe("السماح");
    expect(byId("consent-deny")?.textContent).toBe("الرفض");
    expect(byId("consent-scopes")?.textContent).toContain("البقاء متصلًا");
  });

  it.each([
    ["en", "owner", "Owner", "Owner"],
    ["ar", "owner", "Owner", "مالك"],
    ["ar", "role-custom-1", "Reviewer", "Reviewer"],
  ] as const)("shows the role in %s for key %s as %s", async (locale, role, roleName, shown) => {
    stub({
      workspaces: pageOf(WORKSPACES.map((workspace) => ({ ...workspace, role, role_name: roleName }))),
    });
    await open(QUERY, locale);
    expect(byId("consent-workspace-w1")?.textContent).toContain(shown);
  });
});
