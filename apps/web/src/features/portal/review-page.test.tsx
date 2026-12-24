import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import {
  byText,
  callsTo,
  click,
  closeApp,
  json,
  openApp,
  refusal,
  settle,
  stubApi,
} from "../../../test/support/app";

afterEach(closeApp);

const TOKEN = `${"a".repeat(42)}A`;
const REVIEW = `/review#token=${TOKEN}`;
const bodyOf = (stub: ReturnType<typeof stubApi>, part: string) =>
  JSON.parse(String(callsTo(stub, "POST", part)[0]?.[1]?.body));
const openButton = (host: HTMLElement) => byText(host, "button", "Open your review");
const status = (host: HTMLElement) => [...host.querySelectorAll('[role="status"]')].at(-1) ?? null;
const later = () => {
  let answer: (response: Response) => void = () => undefined;
  const wait = () => new Promise<Response>((resolve) => (answer = resolve));
  return { wait, answer: (response: Response) => act(async () => answer(response)) };
};

describe("the review landing page", () => {
  it("is quiet and offers no action while the page is still loading", async () => {
    const page = later();
    stubApi({ portalPage: page.wait });
    const { host } = await openApp(REVIEW);
    expect(status(host)?.getAttribute("aria-busy")).toBe("true");
    expect(() => openButton(host)).toThrow();
    await page.answer(json({ data: { nonce: "nonce-1" } }));
    expect(openButton(host)).toBeTruthy();
  });

  it("sends only the page read on load, removes the token from the address and offers the one action", async () => {
    const stub = stubApi();
    const { host, router } = await openApp(REVIEW);
    expect(callsTo(stub, "POST", "/api/portal")).toHaveLength(0);
    expect(router.state.location.hash).toBe("");
    expect(document.title).not.toContain(TOKEN);
    expect(stub.mock.calls.every(([url]) => !url.includes(TOKEN))).toBe(true);
    expect(host.querySelector("h1")?.textContent).toBe("Open your review");
    expect([...host.querySelectorAll("button")].map((button) => button.textContent)).toEqual([
      "Open your review",
    ]);
  });

  it.each([
    ["without remembering", false],
    ["remembering this device", true],
  ])(
    "opens %s: one POST with the token and nonce, a busy button, the open state only after the answer",
    async (_name, remember) => {
      const opening = later();
      const stub = stubApi({ portalOpen: opening.wait });
      const { host } = await openApp(REVIEW);
      if (remember) click(host.querySelector<HTMLInputElement>('input[type="checkbox"]') as HTMLInputElement);
      click(openButton(host));
      click(openButton(host));
      await settle();
      expect(callsTo(stub, "POST", "/api/portal/open")).toHaveLength(1);
      expect(bodyOf(stub, "/api/portal/open")).toEqual({ token: TOKEN, nonce: "nonce-1", remember });
      expect(openButton(host).getAttribute("aria-busy")).toBe("true");
      expect(host.textContent).not.toContain("Your review is open");
      await opening.answer(json({ data: { state: "opened" } }));
      expect(status(host)?.textContent).toContain("Your review is open");
    },
  );
});

describe("the review landing page: a link that cannot be opened", () => {
  it.each([
    ["dead", "This link no longer works. Ask the person who sent it to send a new one."],
    ["consumed", "This link was already opened on another device."],
  ])("a %s link answers its one text with no date and offers a new link", async (state, words) => {
    stubApi({ portalOpen: () => json({ data: { state } }) });
    const { host } = await openApp(REVIEW);
    click(openButton(host));
    await settle();
    expect(host.textContent).toContain(words);
    expect(host.textContent).not.toMatch(/20\d\d/);
    expect(() => openButton(host)).toThrow();
    expect(byText(host, "button", "Request a new link")).toBeTruthy();
  });

  it("claims a new link was sent only after the server answered, with a busy button meanwhile", async () => {
    const asking = later();
    const stub = stubApi({
      portalOpen: () => json({ data: { state: "dead" } }),
      portalNewLink: asking.wait,
    });
    const { host } = await openApp(REVIEW);
    click(openButton(host));
    await settle();
    click(byText(host, "button", "Request a new link"));
    await settle();
    expect(bodyOf(stub, "/api/portal/new-link")).toEqual({ token: TOKEN, nonce: "nonce-1" });
    expect(byText(host, "button", "Request a new link").getAttribute("aria-busy")).toBe("true");
    expect(host.textContent).not.toContain("we sent");
    await asking.answer(json({ data: { state: "sent" } }));
    expect(status(host)?.textContent).toContain("If that link was ever valid, we sent a new one");
  });
});

describe("the review landing page with no mail server", () => {
  const ASK_TEAM = "Ask the team that sent it for a new link.";
  const noButton = () => document.querySelector('[data-testid="review-new-link"]') === null;
  const noMail = () => json({ data: { open: true, admin: true, mail: false } });

  it.each(["dead", "consumed"])("says to ask the team about a %s link, with no button", async (state) => {
    stubApi({ portalOpen: () => json({ data: { state } }), signUpMode: noMail });
    const { host } = await openApp(REVIEW);
    click(openButton(host));
    await settle();
    expect([host.textContent?.includes(ASK_TEAM), noButton()]).toEqual([true, true]);
  });

  it("turns to the same words when a page that could not read the mode is refused for mail", async () => {
    stubApi({
      portalOpen: () => json({ data: { state: "dead" } }),
      signUpMode: () => refusal("service_unavailable", 503),
      portalNewLink: () => refusal("conflict", 409, { reason: "mail_not_set_up" }),
    });
    const { host } = await openApp(REVIEW);
    click(openButton(host));
    await settle();
    click(byText(host, "button", "Request a new link"));
    await settle();
    expect([host.textContent?.includes(ASK_TEAM), noButton()]).toEqual([true, true]);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });
});

describe("the review landing page: a stale page and a failed load", () => {
  it("an open refused for its nonce says the page was open too long and the reload button reads the page again", async () => {
    let refused = true;
    const stub = stubApi({
      portalOpen: () =>
        refused ? refusal("link_unusable", 400, { reason: "no_nonce" }) : json({ data: { state: "opened" } }),
    });
    const { host } = await openApp(REVIEW);
    click(openButton(host));
    await settle();
    expect(host.textContent).toContain("This page was open too long. Load it again to continue.");
    expect(() => openButton(host)).toThrow();
    refused = false;
    click(byText(host, "button", "Load again"));
    await settle();
    expect(callsTo(stub, "GET", "/api/portal/page")).toHaveLength(2);
    click(openButton(host));
    await settle();
    expect(status(host)?.textContent).toContain("Your review is open");
  });

  it.each([
    ["the session probe", "/review", "portalSession"],
    ["the page read", REVIEW, "portalPage"],
  ] as const)("a failed %s says it could not load and a button tries again", async (_name, path, route) => {
    let working = false;
    const stub = stubApi({
      [route]: () =>
        working ? json({ data: { state: "none", nonce: "nonce-1" } }) : refusal("service_unavailable", 503),
    });
    const { host } = await openApp(path);
    expect(host.textContent).toContain("We could not load this page. Try again.");
    expect(host.textContent).not.toContain("Open your link again");
    working = true;
    click(byText(host, "button", "Try again"));
    await settle();
    expect(host.textContent).not.toContain("We could not load this page");
    expect(
      callsTo(stub, "GET", path === "/review" ? "/api/portal/session" : "/api/portal/page"),
    ).toHaveLength(2);
  });
});

describe("the review landing page: throttle and no token", () => {
  it.each([
    ["open", true],
    ["new-link", false],
  ])("a throttled %s says to wait and changes nothing", async (_name, onOpen) => {
    stubApi({
      portalOpen: () => (onOpen ? refusal("too_many_requests", 429) : json({ data: { state: "dead" } })),
      portalNewLink: () => refusal("too_many_requests", 429),
    });
    const { host } = await openApp(REVIEW);
    click(openButton(host));
    await settle();
    if (!onOpen) click(byText(host, "button", "Request a new link"));
    await settle();
    expect(host.textContent).toContain("Too many tries");
    expect(host.textContent).toContain("Wait a while, then try again. Nothing was changed.");
    expect(host.textContent).not.toContain("we sent");
  });

  it.each([
    ["no session on this device", { state: "none" }, "ask the person who sent it for a new one"],
    ["a live session", { state: "ready", expires_at: "2099-12-01T00:00:00.000Z" }, "Your review is open"],
  ])("without a token in the address, %s", async (_name, answer, words) => {
    const stub = stubApi({ portalSession: () => json({ data: answer }) });
    const { host } = await openApp("/review");
    expect(callsTo(stub, "GET", "/api/portal/page")).toHaveLength(0);
    expect(host.textContent).toContain(words);
    expect(() => openButton(host)).toThrow();
  });
});
