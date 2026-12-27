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
} from "../../test/support/app";

const RETURN_KEY = "shoutory.social-return";

afterEach(() => {
  vi.restoreAllMocks();
  sessionStorage.clear();
  closeApp();
});

const GOOGLE = { id: "google", name: "Google" };
const GITHUB = { id: "github", name: "GitHub" };
const offered = (...rows: object[]) => ({ socialProviders: () => json(rows) });
const spyAssign = () => vi.spyOn(window.location, "assign").mockImplementation(() => undefined);
const button = (host: ParentNode, id: string) =>
  host.querySelector<HTMLButtonElement>(`[data-testid="social-${id}"]`);

describe("the sign-in page's provider buttons", () => {
  it.each([
    ["none configured", [], []],
    ["one configured", [GOOGLE], ["google"]],
    ["both configured", [GOOGLE, GITHUB], ["google", "github"]],
  ])("%s: shows exactly the configured providers", async (_what, rows, shown) => {
    stubApi(offered(...rows));
    const { host } = await openApp("/sign-in");
    await settle();
    const ids = [...host.querySelectorAll('[data-testid^="social-"]')].map((node) =>
      node.getAttribute("data-testid")?.replace("social-", ""),
    );
    expect(ids.filter((id) => id !== "buttons")).toEqual(shown);
  });

  it.each([
    ["en" as const, "Continue with Google"],
    ["ar" as const, "المتابعة عبر Google"],
  ])("%s: the button names the provider the server sent", async (locale, label) => {
    stubApi(offered(GOOGLE));
    const { host } = await openApp("/sign-in", locale);
    await settle();
    expect(button(host, "google")?.textContent).toBe(label);
  });

  it("an unreadable provider list offers none and leaves the password form working", async () => {
    stubApi({ socialProviders: () => refusal("service_unavailable", 503) });
    const { host } = await openApp("/sign-in");
    await settle();
    expect(host.querySelector('[data-testid^="social-"]')).toBeNull();
    expect(host.querySelector('input[name="password"]')).not.toBeNull();
  });
});

describe("pressing a provider button", () => {
  it("a press asks the server to start, then sends the browser to the https address it answered", async () => {
    const assign = spyAssign();
    const stub = stubApi({
      ...offered(GOOGLE),
      socialStart: () => json({ url: "https://accounts.example.test/o/auth?state=s1" }),
    });
    const { host } = await openApp("/sign-in");
    await settle();
    click(button(host, "google") as HTMLElement);
    await settle();
    const [, init] = callsTo(stub, "POST", "/api/auth/social/start")[0] ?? [];
    expect(JSON.parse(String(init?.body))).toEqual({ provider: "google" });
    expect(assign).toHaveBeenCalledWith("https://accounts.example.test/o/auth?state=s1");
  });

  it.each([
    ["an http address", "http://accounts.example.test/auth"],
    ["a script address", "javascript:alert(1)"],
    ["not an address", "somewhere"],
  ])("%s from the server is never followed", async (_what, url) => {
    const assign = spyAssign();
    stubApi({ ...offered(GOOGLE), socialStart: () => json({ url }) });
    const { host } = await openApp("/sign-in");
    await settle();
    click(button(host, "google") as HTMLElement);
    await settle();
    expect(assign).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
  });

  it.each([
    ["too many attempts", () => refusal("too_many_requests", 429), /too many attempts/i],
    ["unreachable", () => refusal("service_unavailable", 503), /not reachable/i],
  ])("%s: says so and keeps the button for another try", async (_what, answer, words) => {
    spyAssign();
    stubApi({ ...offered(GOOGLE), socialStart: answer });
    const { host } = await openApp("/sign-in");
    await settle();
    click(button(host, "google") as HTMLElement);
    await settle();
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(words);
    expect(button(host, "google")?.getAttribute("aria-disabled")).toBeNull();
  });
});

describe("where the provider sends the browser back", () => {
  it.each([
    ["unverified", /not verified with the provider/i],
    ["not_linked", /confirm the email with the link we sent you or reset your password/i],
    ["closed", /sign-up is closed/i],
    ["state", /sign-in expired/i],
    ["provider_refused", /did not accept the sign-in/i],
    ["denied", /cancelled/i],
    ["throttled", /too many attempts/i],
    ["unavailable", /not reachable/i],
    ["address_refused", /this email address cannot be used here/i],
    ["a-word-nobody-sent", /did not accept the sign-in/i],
    ["account_suspended", /This account is suspended/],
  ])("reason %s shows its own words and a way back", async (reason, words) => {
    stubApi();
    const { host } = await openApp(`/auth/social/error?reason=${reason}`);
    await settle();
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(words);
    expect(byText(host, "a", "Back to sign in").getAttribute("href")).toBe("/sign-in");
  });

  it("text the address carries is never shown", async () => {
    stubApi();
    const { host } = await openApp("/auth/social/error?reason=%3Cb%3Ehello%3C%2Fb%3E");
    await settle();
    expect(host.textContent).not.toContain("hello");
  });

  it.each([
    ["nothing stored", null, "/o/o1"],
    ["a stored page of the app", "/w/w1/posts", "/w/w1/posts"],
    ["another site", "https://evil.example.test/x", "/o/o1"],
    ["a protocol-relative address", "//evil.example.test/x", "/o/o1"],
  ])("a finished sign-in with %s goes to %s", async (_what, stored, landed) => {
    stubApi();
    if (stored !== null) sessionStorage.setItem(RETURN_KEY, stored);
    const { router } = await openApp("/auth/social/done");
    await settle();
    expect(router.state.location.pathname).toBe(landed);
    expect(sessionStorage.getItem(RETURN_KEY)).toBeNull();
  });
});

describe("a finished provider sign-in that was started by an app's authorization request", () => {
  it("goes back to the server's authorize address as a browser navigation", async () => {
    const assign = spyAssign();
    const authorize =
      "/api/auth/oauth2/authorize?client_id=app-1&redirect_uri=https%3A%2F%2Fc.example.test%2Fcb&sig=s";
    stubApi();
    sessionStorage.setItem(RETURN_KEY, authorize);
    await openApp("/auth/social/done");
    await settle();
    expect(assign).toHaveBeenCalledWith(authorize);
  });
});

describe("where a press remembers to come back to", () => {
  it.each([
    ["no return address", "/sign-in", "/"],
    ["an address of the app", "/sign-in?return-to=%2Fw%2Fw1%2Fposts", "/w/w1/posts"],
    ["another site", "/sign-in?return-to=https%3A%2F%2Fevil.example.test", "/"],
  ])("with %s it stores %s before leaving", async (_what, path, stored) => {
    spyAssign();
    stubApi(offered(GOOGLE));
    const { host } = await openApp(path);
    await settle();
    click(button(host, "google") as HTMLElement);
    await settle();
    expect(sessionStorage.getItem(RETURN_KEY)).toBe(stored);
  });

  it("stores nothing when the server's answer is not followed", async () => {
    spyAssign();
    stubApi({ ...offered(GOOGLE), socialStart: () => json({ url: "http://accounts.example.test/auth" }) });
    const { host } = await openApp("/sign-in");
    await settle();
    click(button(host, "google") as HTMLElement);
    await settle();
    expect(sessionStorage.getItem(RETURN_KEY)).toBeNull();
  });
});
