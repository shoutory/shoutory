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
} from "../../../test/support/app";

afterEach(closeApp);

const TOKEN = `${"d".repeat(42)}A`;
const LINK = `/share/connect#token=${TOKEN}`;
const AUTHORIZE = "https://provider.example.test/authorize";
const spyAssign = () => vi.spyOn(window.location, "assign").mockImplementation(() => undefined);
const page = (over: Record<string, unknown> = {}) =>
  json({
    data: {
      provider: { id: "fixture_oauth", name: "Fixture Network" },
      instance_host: null,
      expires_at: "2026-12-30T10:00:00.000Z",
      ...over,
    },
  });
const connectButton = (host: HTMLElement) => byText(host, "button", "Connect Fixture Network");

describe("the connect link page", () => {
  it("offers one open button, removes the token from the address, then names the provider and what connecting lets the team do", async () => {
    const stub = stubApi({ shareConnect: () => page() });
    const { host, router } = await openApp(LINK);
    expect(router.state.location.hash).toBe("");
    expect(callsTo(stub, "GET", "/api/share/connect")).toHaveLength(0);
    click(byText(host, "button", "Continue"));
    await settle();
    expect(JSON.parse(String(callsTo(stub, "POST", "/api/share/open")[0]?.[1]?.body))).toEqual({
      token: TOKEN,
      kind: "connect",
      nonce: "nonce-1",
      remember: false,
    });
    expect(host.textContent).toContain("Fixture Network");
    expect(host.textContent).toContain("publish posts to this account");
    expect(host.textContent).toContain("until a member of the team confirms it");
    expect(connectButton(host)).toBeTruthy();
  });

  it("names the host a link fixes", async () => {
    stubApi({ shareConnect: () => page({ instance_host: "social.example" }) });
    const { host } = await openApp("/share/connect");
    await settle();
    expect(host.textContent).toContain("social.example");
  });
});

describe("the connect button", () => {
  it("starts the connect once, however often the button is pressed, and follows the address it answers", async () => {
    const assign = spyAssign();
    let release: (response: Response) => void = () => undefined;
    const pending = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const stub = stubApi({ shareConnectStart: () => pending });
    const { host } = await openApp("/share/connect");
    await settle();
    click(connectButton(host));
    click(connectButton(host));
    expect(connectButton(host).getAttribute("aria-busy")).toBe("true");
    release(json({ data: { authorize_url: AUTHORIZE } }));
    await settle();
    expect(callsTo(stub, "POST", "/api/share/connect/start")).toHaveLength(1);
    expect(JSON.parse(String(callsTo(stub, "POST", "/api/share/connect/start")[0]?.[1]?.body))).toEqual({});
    expect(assign).toHaveBeenCalledWith(AUTHORIZE);
  });

  it.each([
    ["a javascript address", "javascript:alert(1)"],
    ["a plain http address", "http://provider.example.test/authorize"],
  ])("does not follow %s", async (_name, address) => {
    const assign = spyAssign();
    stubApi({ shareConnectStart: () => json({ data: { authorize_url: address } }) });
    const { host } = await openApp("/share/connect");
    await settle();
    click(connectButton(host));
    await settle();
    expect(assign).not.toHaveBeenCalled();
    expect(host.textContent).toContain("We could not start the connection");
  });

  it("says too many tries when the start is throttled, and nothing else", async () => {
    stubApi({ shareConnectStart: () => refusal("too_many_requests", 429) });
    const { host } = await openApp("/share/connect");
    await settle();
    click(connectButton(host));
    await settle();
    expect(host.textContent).toContain("Too many tries");
  });
});

describe("what the page says when the provider sends the client back", () => {
  it.each([
    ["connected", "Your account is connected. It starts working once a member of the team confirms it."],
    ["renewed", "Your account is connected. You can close this page."],
    ["connect_wrong_account", "That is not the account the team asked for. Nothing was connected."],
    ["connect_start_again", "That attempt ended or was already used. Press Connect to start again."],
    ["connect_not_accepted", "The server did not accept this sign-in. Press Connect to try again."],
    ["connect_refused", "This account cannot be connected through this link. Contact the team who sent it."],
    ["connect_failed", "We could not finish connecting. Nothing was connected."],
    ["connect_provider_error", "The platform did not allow the connection. Nothing was connected."],
    ["connect_rate_limited", "Too many tries. Wait a while, then try again."],
  ])("%s: says its words and keeps the button", async (reason, words) => {
    stubApi();
    const { host } = await openApp(`/share/connect?reason=${reason}`);
    await settle();
    expect(host.textContent).toContain(words);
    expect(connectButton(host)).toBeTruthy();
  });

  it("ignores a reason it does not know", async () => {
    stubApi();
    const { host } = await openApp("/share/connect?reason=<script>x</script>");
    await settle();
    expect(host.querySelector('[data-testid="connect-result"]')).toBeNull();
    expect(host.textContent).not.toContain("<script>");
  });
});

describe("the connect link page: links that cannot be used", () => {
  it.each([
    ["dead", "This link no longer works here."],
    ["unavailable", "This link is not available right now."],
  ])("a %s open answers its one text and no action", async (state, words) => {
    stubApi({ shareOpen: () => json({ data: { state } }) });
    const { host } = await openApp(LINK);
    click(byText(host, "button", "Continue"));
    await settle();
    expect(host.textContent).toContain(words);
    expect(() => byText(host, "button", "Continue")).toThrow();
  });

  it("a session that ended while reading shows the one dead text", async () => {
    stubApi({ shareConnect: () => refusal("unauthenticated", 401) });
    const { host } = await openApp("/share/connect");
    await settle();
    expect(host.textContent).toContain("This link no longer works here.");
  });

  it("writes the page in Arabic", async () => {
    stubApi();
    const { host } = await openApp("/share/connect", "ar");
    await settle();
    expect(host.textContent).toContain("Fixture Network");
    expect(host.textContent).toContain("ربط");
  });
});
