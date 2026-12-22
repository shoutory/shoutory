import { afterEach, describe, expect, it, vi } from "vitest";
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

// The consent screen: the app is named and labelled, the scopes are in plain words, nothing is sent until a person
// presses a button, and an invalid or expired request is explained without any redirect.
const QUERY = "response_type=code&client_id=app-1&scope=posts%3Aread+offline_access&exp=4102444800&sig=abc";
const CALLBACK = "https://client.example.test/callback?code=code-1&iss=https%3A%2F%2Fapp.example.test";
const DISPLAY = {
  client_id: "app-1",
  name: "Claude Desktop",
  publisher_host: "claude.example.test",
  redirect_host: "client.example.test",
  verified: false,
  scopes: ["posts:read", "offline_access"],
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

  it.each([
    ["en", "client.example.test", "It sends you back to client.example.test"],
    ["en", "127.0.0.1", "It runs on your own computer."],
    ["ar", "localhost", "يعمل على جهازك"],
  ] as const)("says in %s where the app is sent back to: %s", async (locale, redirectHost, words) => {
    stub({ display: () => json({ data: { ...DISPLAY, redirect_host: redirectHost } }) });
    await open(QUERY, locale);
    expect(byId("consent-callback")?.textContent).toContain(words);
  });

  it("says nothing of a callback host when the answer has none", async () => {
    stub({ display: () => json({ data: { ...DISPLAY, redirect_host: null } }) });
    await open();
    expect(byId("consent-callback")).toBeNull();
  });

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
    [["posts:read", "approvals:decide"], false, true],
  ])("says what a daily limit and the right to decide mean only for %j", async (scopes, limit, decide) => {
    stub({ display: () => json({ data: { ...DISPLAY, scopes } }) });
    await open();
    expect([byId("consent-limit") !== null, byId("consent-decide") !== null]).toEqual([limit, decide]);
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
  const BARRED_AR = "لا يسمح بحذف المنشورات إلا المالك أو المشرف";

  it.each([
    ["en", 2, [BARRED_EN, "You are neither in: Acme One.", "Untick those workspaces or deny"], true],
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
