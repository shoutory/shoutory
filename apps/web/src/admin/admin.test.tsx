import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ADMIN_PROVIDERS,
  byText,
  click,
  closeApp,
  json,
  openAccount,
  openAdmin,
  openApp,
  refusal,
  rowOf,
  settle,
  stubApi,
} from "../../test/support/app";
import { stubHome } from "../../test/support/today";

afterEach(closeApp);

const NOT_ADMIN = { admin: () => json({ data: { admin: false } }) };
const FAILED = { admin: () => refusal("service_unavailable", 503) };
const adminCalls = (stub: ReturnType<typeof stubApi>) =>
  stub.mock.calls.filter(([url]) => url.includes("/api/v1/admin/"));
// The shell's dot reads on every page an instance admin opens, so it is none of a screen's own calls.
const screenCalls = (stub: ReturnType<typeof stubApi>) =>
  adminCalls(stub)
    .map(([url]) => url)
    .filter((url) => !url.endsWith("/monitoring/attention"));

// The account menu holds the entry to the operator's pages.
const adminEntry = async () => {
  await openAccount();
  return document.querySelector('[role="dialog"] a[href="/admin"]');
};

describe("the Admin entry and frame", () => {
  it.each([
    ["a non-admin", NOT_ADMIN],
    ["a failed admin read", FAILED],
  ])("%s sees no Admin entry and no error page", async (_who, api) => {
    stubHome(api);
    const { host } = await openApp("/w/w1");
    expect(await adminEntry()).toBeNull();
    expect(host.querySelector("nav")).not.toBeNull();
    expect(host.querySelector('main [role="alert"]')).toBeNull();
  });

  it.each([
    ["a non-admin", NOT_ADMIN, "/admin"],
    ["a non-admin", NOT_ADMIN, "/admin/flags"],
    ["a non-admin", NOT_ADMIN, "/admin/providers"],
  ])("%s opening %s gets the not-found page and no admin call", async (_who, api, path) => {
    const stub = stubApi(api);
    const { host } = await openApp(path);
    expect(host.querySelector("h1")?.textContent).toBe("Page not found");
    expect(adminCalls(stub)).toHaveLength(0);
  });

  it.each([
    ["a failed admin read", FAILED],
    ["a failed workspace list", { workspaces: () => refusal("service_unavailable", 503) }],
  ])("%s opening /admin/flags shows the error panel and Retry reads the shell again", async (_who, api) => {
    const stub = stubApi(api);
    const { host } = await openApp("/admin/flags");
    expect(host.querySelector('main [role="alert"]')).not.toBeNull();
    expect(host.querySelector("h1")?.textContent).not.toBe("Page not found");
    const before = stub.mock.calls.filter(([url]) => url.includes("/api/v1/instance/admin")).length;
    click(byText(host.querySelector("main") as HTMLElement, "button", "Retry"));
    await settle();
    const after = stub.mock.calls.filter(([url]) => url.includes("/api/v1/instance/admin")).length;
    expect(after).toBeGreaterThan(before);
    expect(adminCalls(stub)).toHaveLength(0);
  });

  it("an instance admin sees the entry, /admin lands on the flags, and the nav lists the nine screens", async () => {
    const { host, router } = await openAdmin("/admin");
    expect((await adminEntry())?.textContent).toBe("Admin");
    expect(router.state.location.pathname).toBe("/admin/flags");
    const links = [...host.querySelectorAll('nav[aria-label="Admin sections"] a')];
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/admin/flags",
      "/admin/signup",
      "/admin/users",
      "/admin/workspaces",
      ...["/admin/monitoring", "/admin/numbers"],
      "/admin/system",
      "/admin/releases",
      "/admin/providers",
    ]);
  });
});

describe("a failed read of an admin screen", () => {
  it.each([
    ["/admin/flags", "adminFlags"],
    ["/admin/monitoring", "adminMonitoring"],
    ["/admin/numbers", "adminNumbers"],
    ["/admin/releases", "adminSystem"],
    ["/admin/signup", "adminSettings"],
  ])("%s shows the error panel with Retry and keeps the admin frame", async (path, key) => {
    const { host } = await openAdmin(path, { [key]: () => refusal("service_unavailable", 503) });
    expect(host.querySelector('main [role="alert"]')).not.toBeNull();
    expect(host.querySelector('nav[aria-label="Admin sections"]')).not.toBeNull();
    click(byText(host.querySelector("main") as HTMLElement, "button", "Retry"));
    await settle();
  });
});

describe("the provider apps screen: each network's API", () => {
  it("shows each network's API version and the day it ends, or that no date is announced", async () => {
    const { host } = await openAdmin("/admin/providers");
    const ending = rowOf(host, "Fixture Network").textContent;
    expect(ending).toContain("v2");
    expect(ending).toContain("2099-03-01");
    expect(rowOf(host, "Instance Network").textContent).toContain("No end date announced");
  });

  it.each([
    ["30 days ahead", "2099-03-31", "Version expires in 30 days"],
    ["one day ahead", "2099-03-02", "Version expires in 1 day"],
    ["today", "2099-03-01", "Version expires today"],
    ["yesterday", "2099-02-28", "Version expired on"],
    ["no date", null, "No end date announced"],
  ])("says how long the version has, %s", async (_when, endsOn, words) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2099-03-01T23:30:00Z"));
    try {
      const row = { ...ADMIN_PROVIDERS[0], api_ends_on: endsOn };
      const { host } = await openAdmin("/admin/providers", { adminProviders: () => json({ data: [row] }) });
      const shown = rowOf(host, "Fixture Network").textContent?.replace(/[⁦-⁩]/g, "");
      expect(shown).toContain(words);
      if (endsOn !== null) expect(shown).toContain(endsOn);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the provider apps screen", () => {
  it("lists each provider with the redirect URI to register, or says an instance provider registers itself, and changes nothing", async () => {
    const { host, stub } = await openAdmin("/admin/providers");
    expect(host.querySelector("h1")?.textContent).toBe("Provider apps");
    const fixed = rowOf(host, "Fixture Network");
    expect(fixed.textContent).toContain(ADMIN_PROVIDERS[0]?.redirect_uri);
    expect(fixed.querySelector('[dir="ltr"]')?.textContent).toBe(ADMIN_PROVIDERS[0]?.redirect_uri);
    expect(rowOf(host, "Instance Network").textContent).toMatch(/registers itself on each server/i);
    expect(host.querySelector('[data-testid="providers-scroll"] :is(button, input)')).toBeNull();
    // The channel-provider table is read-only; the sign-in credentials above it read their own list.
    expect(screenCalls(stub)).toEqual(["/api/v1/admin/social-providers", "/api/v1/admin/providers"]);
  });

  it("scrolls inside a named region that takes focus, so a keyboard can reach a table wider than the screen", async () => {
    const { host } = await openAdmin("/admin/providers");
    const scroll = host.querySelector('[data-testid="providers-scroll"]');
    expect(scroll?.getAttribute("role")).toBe("region");
    expect(scroll?.getAttribute("aria-label")).toBe("Providers");
    expect(scroll?.getAttribute("tabindex")).toBe("0");
    expect(scroll?.querySelector("table")).not.toBeNull();
    expect(scroll?.querySelector("table")?.hasAttribute("aria-label")).toBe(false);
  });

  it.each([
    ["client_document", /publishes its own client document/i],
    ["none", /own bot token or webhook address/i],
  ])(
    "says what a provider with %s registration needs, and shows no redirect address",
    async (registration, words) => {
      const row = { ...ADMIN_PROVIDERS[1], id: "fixture_other", display_name: "Other Network", registration };
      const { host } = await openAdmin("/admin/providers", { adminProviders: () => json({ data: [row] }) });
      const shown = rowOf(host, "Other Network");
      expect(shown.textContent).toMatch(words);
      expect(shown.querySelector('[dir="ltr"]')).toBeNull();
    },
  );

  it("says there are no providers in this build when the list is empty", async () => {
    const { host } = await openAdmin("/admin/providers", { adminProviders: () => json({ data: [] }) });
    expect(host.querySelector('[data-kind="first-use"]')?.textContent).toMatch(/no providers in this build/i);
  });

  it("a failed read shows the error panel with Retry, which reads again", async () => {
    let failing = true;
    const { host, stub } = await openAdmin("/admin/providers", {
      adminProviders: () => (failing ? refusal("service_unavailable", 503) : json({ data: ADMIN_PROVIDERS })),
    });
    expect(host.querySelector('main [role="alert"]')).not.toBeNull();
    failing = false;
    click(byText(host.querySelector("main") as HTMLElement, "button", "Retry"));
    await settle();
    expect(rowOf(host, "Fixture Network")).not.toBeNull();
    expect(adminCalls(stub).filter(([url]) => url === "/api/v1/admin/providers")).toHaveLength(2);
  });
});
