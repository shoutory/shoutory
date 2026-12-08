import { afterEach, describe, expect, it, vi } from "vitest";
import {
  byText,
  callsTo,
  click,
  closeApp,
  confirmPassword,
  json,
  needsPassword,
  openApp,
  refusal,
  settle,
  stubApi,
} from "../../test/support/app";

afterEach(() => {
  vi.restoreAllMocks();
  sessionStorage.clear();
  closeApp();
});

const PATH = "/account/security";
const GOOGLE = { id: "google", name: "Google" };
const GITHUB = { id: "github", name: "GitHub" };
const ROW = {
  id: "0190a000-0000-7000-8000-0000000000e1",
  provider: "github",
  linked_at: "2026-11-20T10:00:00Z",
};
const offered = (...rows: object[]) => ({ socialProviders: () => json(rows) });
const linked = (accounts: object[], canUnlink: boolean) => ({
  socialAccounts: () => json({ accounts, can_unlink: canUnlink }),
});
const spyAssign = () => vi.spyOn(window.location, "assign").mockImplementation(() => undefined);
const section = (host: ParentNode) => host.querySelector('section[aria-labelledby="linked-heading"]');

async function open(api: Parameters<typeof stubApi>[0]) {
  const stub = stubApi(api);
  const opened = await openApp(PATH);
  await settle();
  return { stub, ...opened };
}

describe("the linked providers block of the security page", () => {
  it("shows nothing when no provider is switched on and none is linked", async () => {
    const { host } = await open({});
    expect(section(host)).toBeNull();
  });

  it("lists what is linked from the server's answer and offers only the providers not yet linked", async () => {
    const { host } = await open({ ...offered(GOOGLE, GITHUB), ...linked([ROW], true) });
    expect(section(host)?.querySelector("ul")?.textContent).toContain("GitHub");
    expect(host.querySelector('[data-testid="social-github"]')).toBeNull();
    expect(host.querySelector('[data-testid="social-google"]')?.textContent).toBe("Link Google");
  });

  it("writes the day a provider was linked in the zone the person saved", async () => {
    localStorage.setItem("shoutory.zone", "Asia/Dubai");
    try {
      const { host } = await open({ ...offered(GOOGLE, GITHUB), ...linked([ROW], true) });
      const written = section(host)?.querySelector("time")?.textContent ?? "";
      expect(written).toContain("GMT+4");
      expect(written).not.toContain("UTC");
    } finally {
      localStorage.removeItem("shoutory.zone");
    }
  });

  it("an only way to sign in cannot be removed: the button says why and sends nothing", async () => {
    const { host, stub } = await open({ ...offered(GITHUB), ...linked([ROW], false) });
    const remove = host.querySelector<HTMLButtonElement>('[data-testid="unlink-github"]');
    expect(remove?.getAttribute("aria-disabled")).toBe("true");
    expect(host.textContent).toMatch(/only way to sign in/i);
    click(remove as HTMLElement);
    await settle();
    expect(callsTo(stub, "POST", "/api/auth/social/unlink")).toHaveLength(0);
  });

  it("a removal says what stays, asks for the password once, and sends the account id", async () => {
    const { host, stub } = await open({
      ...offered(GITHUB),
      ...linked([ROW], true),
      ...needsPassword("socialUnlink", () => json({ status: true })),
    });
    click(host.querySelector('[data-testid="unlink-github"]') as HTMLElement);
    await settle();
    expect(document.body.textContent).toMatch(/your other ways to sign in stay as they are/i);
    click(byText(document.body, '[role="dialog"] button', "Remove sign-in"));
    await settle();
    await confirmPassword();
    const bodies = callsTo(stub, "POST", "/api/auth/social/unlink").map(([, init]) =>
      JSON.parse(String(init?.body)),
    );
    expect(bodies).toEqual([{ accountId: ROW.id }, { accountId: ROW.id }]);
    expect(callsTo(stub, "POST", "/api/auth/verify-password")).toHaveLength(1);
  });
});

describe("removing and linking a provider", () => {
  it("the server's last-method refusal is shown in words and nothing is claimed removed", async () => {
    const { host } = await open({
      ...offered(GITHUB),
      ...linked([ROW], true),
      socialUnlink: () => refusal("conflict", 409, { reason: "last_method" }),
    });
    click(host.querySelector('[data-testid="unlink-github"]') as HTMLElement);
    await settle();
    click(byText(document.body, '[role="dialog"] button', "Remove sign-in"));
    await settle();
    expect(document.body.querySelector('[role="alert"]')?.textContent).toMatch(/only way to sign in/i);
  });

  it("linking asks for the password, sends the provider, and follows the address the server answered", async () => {
    const assign = spyAssign();
    const { host, stub } = await open({
      ...offered(GOOGLE),
      ...linked([], true),
      ...needsPassword("socialLink", () => json({ url: "https://accounts.example.test/link?state=s2" })),
    });
    click(host.querySelector('[data-testid="social-google"]') as HTMLElement);
    await settle();
    await confirmPassword();
    const bodies = callsTo(stub, "POST", "/api/auth/social/link").map(([, init]) =>
      JSON.parse(String(init?.body)),
    );
    expect(bodies).toEqual([{ provider: "google" }, { provider: "google" }]);
    expect(assign).toHaveBeenCalledWith("https://accounts.example.test/link?state=s2");
    expect(sessionStorage.getItem("shoutory.social-return")).toBe("/account/security?linked=1");
  });

  it.each([
    ["after a link", `${PATH}?linked=1`, true],
    ["on an ordinary visit", PATH, false],
  ])("the linked notice is shown only %s", async (_what, path, shown) => {
    stubApi({ ...offered(GOOGLE), ...linked([ROW], true) });
    const { host } = await openApp(path);
    await settle();
    expect(/provider is linked/i.test(host.textContent ?? "")).toBe(shown);
  });

  it("explains the same-email rule and the password-by-reset-mail path for a provider-only account", async () => {
    const { host } = await open({ ...offered(GOOGLE), ...linked([], false) });
    expect(section(host)?.textContent).toMatch(/same as this account's/i);
    expect(section(host)?.querySelector("a")?.getAttribute("href")).toBe("/forgot");
  });

  it("an unreadable list shows the error panel instead of an empty block", async () => {
    const { host } = await open({
      ...offered(GOOGLE),
      socialAccounts: () => refusal("service_unavailable", 503),
    });
    expect(host.querySelector('main [role="alert"]')).not.toBeNull();
  });
});
