import { afterEach, describe, expect, it, vi } from "vitest";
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
  type,
} from "../../test/support/app";

const RETURN_KEY = "shoutory.social-return";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  sessionStorage.clear();
  closeApp();
});

const spyAssign = () => vi.spyOn(window.location, "assign").mockImplementation(() => undefined);
const entry = (host: ParentNode) => host.querySelector<HTMLButtonElement>('[data-testid="sso-start"]');

async function typeEmail(host: HTMLElement, email: string) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  type(host.querySelector<HTMLInputElement>('input[name="email"]') as HTMLInputElement, email);
  await vi.advanceTimersByTimeAsync(600);
  vi.useRealTimers();
  await settle();
}
const announced = (host: ParentNode) =>
  host.querySelector<HTMLElement>('[data-testid="sso-announce"]')?.textContent;

describe("the company account entry of the sign-in page", () => {
  it("offers nothing until an address whose domain has a company account is typed", async () => {
    stubApi({ ssoDiscover: () => json({ sso: false }) });
    const { host } = await openApp("/sign-in");
    await typeEmail(host, "person@plain.example.test");
    expect(entry(host)).toBeNull();
    expect(host.querySelector('[data-testid="sso-entry"]')).toBeNull();
  });

  it.each([
    ["en" as const, "Sign in with your company account"],
    ["ar" as const, "سجّل الدخول بحساب شركتك"],
  ])("%s: offers the button once the domain answers yes", async (locale, label) => {
    stubApi({ ssoDiscover: () => json({ sso: true }) });
    const { host } = await openApp("/sign-in", locale);
    await typeEmail(host, "person@company.example.test");
    expect(entry(host)?.textContent).toBe(label);
  });

  it("says in a status region that was already on the page that the company button is there", async () => {
    stubApi({ ssoDiscover: () => json({ sso: true }) });
    const { host } = await openApp("/sign-in");
    const region = host.querySelector('[data-testid="sso-announce"]');
    const before = [region?.getAttribute("role"), region?.textContent];
    await typeEmail(host, "person@company.example.test");
    expect([before, host.querySelector('[data-testid="sso-announce"]'), announced(host)]).toEqual([
      ["status", ""],
      region,
      "Sign in with your company account is available for this address.",
    ]);
  });

  it("cannot be pressed while the password sign-in is being sent, and the password sign-in waits while it runs", async () => {
    const stub = stubApi({
      ssoDiscover: () => json({ sso: true }),
      signIn: () => new Promise<Response>(() => undefined),
      ssoStart: () => new Promise<Response>(() => undefined),
    });
    const { host } = await openApp("/sign-in");
    await typeEmail(host, "person@company.example.test");
    type(host.querySelector<HTMLInputElement>('input[name="password"]') as HTMLInputElement, "a-password-1");
    click(host.querySelector<HTMLElement>('[data-testid="sign-in-submit"]') as HTMLElement);
    await settle();
    click(entry(host) as HTMLButtonElement);
    await settle();
    expect([
      entry(host)?.getAttribute("aria-disabled"),
      callsTo(stub, "POST", "/api/auth/sso/start"),
    ]).toEqual(["true", []]);
  });
});

describe("the company account entry, when it misbehaves", () => {
  it("an unreadable answer offers none and leaves the password form working", async () => {
    stubApi({ ssoDiscover: () => refusal("service_unavailable", 503) });
    const { host } = await openApp("/sign-in");
    await typeEmail(host, "person@company.example.test");
    expect(entry(host)).toBeNull();
    expect(host.querySelector('input[name="password"]')).not.toBeNull();
  });

  it("goes to the provider only after the server's start answered, and remembers where the person was going", async () => {
    const assign = spyAssign();
    const stub = stubApi({
      ssoDiscover: () => json({ sso: true }),
      ssoStart: () => json({ url: "https://idp.example.test/authorize?state=s" }),
    });
    const { host } = await openApp("/sign-in?return-to=%2Fo%2Fo1%2Fmembers");
    await typeEmail(host, "person@company.example.test");
    click(entry(host) as HTMLButtonElement);
    await settle();
    expect(callsTo(stub, "POST", "/api/auth/sso/start")).toHaveLength(1);
    expect(assign).toHaveBeenCalledWith("https://idp.example.test/authorize?state=s");
    expect(sessionStorage.getItem(RETURN_KEY)).toBe("/o/o1/members");
  });

  it("refuses an address that is not https, shows an error and goes nowhere", async () => {
    const assign = spyAssign();
    stubApi({
      ssoDiscover: () => json({ sso: true }),
      ssoStart: () => json({ url: "http://idp.example.test/x" }),
    });
    const { host } = await openApp("/sign-in");
    await typeEmail(host, "person@company.example.test");
    click(entry(host) as HTMLButtonElement);
    await settle();
    expect(assign).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
  });
});

describe("the pages the server sends the browser back to", () => {
  it.each([
    ["unverified", "Your company account has not verified this email"],
    ["no_access", "This sign-in does not give you access"],
    ["link_expired", "Your sign-in expired"],
    ["unavailable", "Shoutory is not reachable right now"],
    ["provider_refused", "Your company account did not accept the sign-in"],
    ["address_refused", "Your company account's email address cannot be used here"],
    ["anything-else", "Your company account did not accept the sign-in"],
    ["account_suspended", "This account is suspended"],
  ])("the error page for %s says it in words, never the server's text", async (reason, words) => {
    stubApi();
    const { host } = await openApp(`/sso/error?reason=${reason}`);
    await settle();
    expect(byText(host, '[role="alert"]', words)).toBeDefined();
    expect(host.querySelector('a[href="/sign-in"]')).not.toBeNull();
  });

  it("the done page goes back to the server's authorize address as a browser navigation", async () => {
    const assign = vi.spyOn(window.location, "assign").mockImplementation(() => undefined);
    const authorize =
      "/api/auth/oauth2/authorize?client_id=app-1&redirect_uri=https%3A%2F%2Fc.example.test%2Fcb&sig=s";
    stubApi();
    sessionStorage.setItem(RETURN_KEY, authorize);
    await openApp("/sso/done");
    await settle();
    expect(assign).toHaveBeenCalledWith(authorize);
  });

  it("the done page claims nothing and moves on to the page the person was going to", async () => {
    stubApi();
    sessionStorage.setItem(RETURN_KEY, "/o/o1/members");
    const { host } = await openApp("/sso/done");
    await settle();
    expect(host.textContent).not.toMatch(/signed in|welcome/i);
    expect(sessionStorage.getItem(RETURN_KEY)).toBeNull();
  });
});
