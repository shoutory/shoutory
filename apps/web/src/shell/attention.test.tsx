import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type Api,
  click,
  closeApp,
  json,
  MONITORING,
  openAdmin,
  openApp,
  press,
  refusal,
  settle,
  stubApi,
} from "../../test/support/app";

afterEach(closeApp);

const ATTENTION = "/api/v1/admin/monitoring/attention";
const answer = (change: Partial<typeof MONITORING.causes> = {}): Api => ({
  adminAttention: () => json({ data: { ...MONITORING.causes, ...change } }),
});
const NEEDS = answer({ list: [{ cause: "no_worker" }] });

const rail = (host: ParentNode) => host.querySelector('[data-testid="nav-admin"]')?.textContent;
const entry = (host: ParentNode) =>
  host.querySelector('nav[aria-label="Admin sections"] a[href="/admin/monitoring"]');

describe("the dot that says something needs the operator", () => {
  it("is on Admin and on Monitoring, with words for a screen reader", async () => {
    const { host } = await openAdmin("/admin/flags", NEEDS);
    for (const link of [host.querySelector('[data-testid="nav-admin"]'), entry(host)]) {
      expect(link?.querySelector('[data-testid="attention-dot"]')).not.toBeNull();
      expect(link?.querySelector(".sr-only")?.textContent).toMatch(/needs you/i);
    }
  });

  it("is in the phone menu beside Admin, and on the menu's button", async () => {
    const { host } = await openAdmin("/w/w1", NEEDS);
    const more = host.querySelector('[data-testid="nav-more"]') as HTMLElement;
    expect(more.querySelector('[data-testid="attention-dot"]')).not.toBeNull();
    press(more, "Enter");
    await settle();
    const item = document.querySelector('[data-testid="nav-more-admin"]');
    expect(item?.querySelector('[data-testid="attention-dot"]')).not.toBeNull();
  });

  it("is absent when nothing needs the operator", async () => {
    const { host } = await openAdmin("/admin/flags", answer());
    expect(host.querySelector('[data-testid="attention-dot"]')).toBeNull();
    expect(entry(host)?.textContent).toBe("Monitoring");
    expect(rail(host)).toBe("Admin");
  });

  it.each<[string, Api]>([
    ["the read fails", { adminAttention: () => refusal("service_unavailable", 503) }],
    ["the causes could not be read", answer({ list: null as unknown as [] })],
    ["a check did not run", answer({ unavailable: ["storage_low"] as unknown as [] })],
  ])("is absent, and Monitoring says the state was not read, when %s", async (_case, api) => {
    const { host } = await openAdmin("/admin/flags", api);
    expect(host.querySelector('[data-testid="attention-dot"]')).toBeNull();
    expect(entry(host)?.textContent).toMatch(/state could not be read/i);
    expect(rail(host)).toBe("Admin");
  });
});

describe("the dot's own read", () => {
  it("is never made for a person who does not run the server", async () => {
    const stub = stubApi();
    await openApp("/w/w1");
    expect(stub.mock.calls.filter(([url]) => url === ATTENTION)).toEqual([]);
  });

  it("is never waited for by the page", async () => {
    const { host } = await openAdmin("/admin/flags", {
      adminAttention: () => new Promise<Response>(() => undefined),
    });
    expect(host.querySelector("h1")?.textContent).toBe("Feature flags");
    expect(entry(host)?.textContent).toBe("Monitoring");
  });

  it("runs on its own timer without keeping the session alive, and drops a dot it can no longer read", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let fail = false;
    const { host, stub, router } = await openAdmin("/admin/flags", {
      adminAttention: () =>
        fail
          ? refusal("unauthenticated", 401)
          : json({ data: { ...MONITORING.causes, list: [{ cause: "x" }] } }),
    });
    expect(host.querySelector('[data-testid="attention-dot"]')).not.toBeNull();
    fail = true;
    await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
    const reads = stub.mock.calls.filter(([url]) => url === ATTENTION);
    expect(reads).toHaveLength(2);
    for (const [, init] of reads) expect(new Headers(init?.headers).get("x-shoutory-session-peek")).toBe("1");
    expect(host.querySelector('[data-testid="attention-dot"]')).toBeNull();
    // A background read that finds the session over takes nobody away from what they are typing.
    expect(router.state.location.pathname).toBe("/admin/flags");
  });

  it("is made again after a vanished server is dismissed", async () => {
    const gone = { ...MONITORING.copies.list[0], id: "gone", state: "vanished" };
    const { host, stub } = await openAdmin("/admin/monitoring", {
      adminMonitoring: () =>
        json({ data: { ...MONITORING, copies: { ...MONITORING.copies, list: [gone] } } }),
    });
    const reads = () => stub.mock.calls.filter(([url]) => url === ATTENTION).length;
    const before = reads();
    click(host.querySelector('[data-testid="dismiss-gone"]') as HTMLElement);
    await settle();
    expect(reads()).toBeGreaterThan(before);
  });
});
