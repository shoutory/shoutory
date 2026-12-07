import { afterEach, describe, expect, it, vi } from "vitest";
import { callsTo, closeApp, json, openApp, refusal, settle, stubApi } from "../../../test/support/app";

afterEach(() => {
  vi.useRealTimers();
  closeApp();
});

const COLOURS = {
  light: { primary: "#0b5fd1", on_primary: "#ffffff" },
  dark: { primary: "#8ab4ff", on_primary: "#101010" },
};
const view = (over: Record<string, unknown> = {}) =>
  json({ data: { product_name: "Acme Social", colours: COLOURS, has_logo: true, ...over } });
const connect = () =>
  json({
    data: {
      provider: { id: "fixture_oauth", name: "Fixture Network" },
      instance_host: null,
      expires_at: "2026-12-30T10:00:00.000Z",
    },
  });
const PAGES = ["/share/connect", "/share/calendar", "/share/preview"] as const;

describe("the share pages with an agency's branding", () => {
  it.each(PAGES)(
    "%s shows the logo of its own origin and the product name in place of the wordmark",
    async (path) => {
      stubApi({ shareBranding: () => view(), shareConnect: connect });
      const { host } = await openApp(path);
      await settle();
      // The calendar page is loaded on demand.
      await vi.waitFor(() => expect(host.querySelector("main img")).not.toBeNull());
      const image = host.querySelector("main img");
      expect([image?.getAttribute("src"), image?.getAttribute("alt")]).toEqual([
        "/api/share/branding/logo",
        "",
      ]);
      expect(host.querySelector("main")?.textContent).toContain("Acme Social");
      expect(host.querySelector("main")?.textContent).not.toContain("Shoutory");
    },
  );

  it("ends the title with the product name", async () => {
    stubApi({ shareBranding: () => view(), shareConnect: connect });
    await openApp("/share/connect");
    await settle();
    expect(document.title).toBe("Connect your account - Acme Social");
  });
});

describe("what the share pages never take from the agency", () => {
  it("keeps what the connect page says about access exactly as it is, whatever the product name says", async () => {
    stubApi({ shareConnect: connect });
    const plain = (await openApp("/share/connect")).host;
    await settle();
    const words = plain.querySelector("main")?.textContent?.replace("Shoutory", "") ?? "";
    closeApp();
    stubApi({
      shareBranding: () => view({ product_name: "Notice: your account is safe", has_logo: false }),
      shareConnect: connect,
    });
    const { host } = await openApp("/share/connect");
    await settle();
    const branded =
      host.querySelector("main")?.textContent?.replace("Notice: your account is safe", "") ?? "";
    expect(branded).toBe(words);
    expect(branded).toContain("publish posts to this account");
  });

  it("shows the instance's own wordmark when the branding cannot be read, and still shows the page", async () => {
    stubApi({ shareBranding: () => refusal("server_error", 500), shareConnect: connect });
    const { host } = await openApp("/share/connect");
    await settle();
    expect(host.querySelector("main")?.textContent).toContain("Shoutory");
    expect(host.textContent).toContain("Fixture Network");
  });
});

describe("a branding read that does not work", () => {
  it("shows the instance's own wordmark when the branding answer is not what was promised", async () => {
    stubApi({ shareBranding: () => json({ data: { product_name: 5 } }), shareConnect: connect });
    const { host } = await openApp("/share/connect");
    await settle();
    expect(host.querySelector("main")?.textContent).toContain("Shoutory");
    expect(host.textContent).toContain("Fixture Network");
  });

  it("gives up on a branding read that is slow, with no retry that does nothing", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    stubApi({ shareBranding: () => new Promise<Response>(() => undefined), shareConnect: connect });
    const { host } = await openApp("/share/connect");
    await vi.advanceTimersByTimeAsync(11_000);
    vi.useRealTimers();
    await settle();
    expect(host.textContent).toContain("Fixture Network");
    expect(host.textContent).not.toContain("Retry");
  });

  it("reads the branding once, after the link is open, and not on the gate before it", async () => {
    const stub = stubApi({ shareBranding: () => view(), shareConnect: connect });
    await openApp(`/share/connect#token=${"d".repeat(42)}A`);
    expect(callsTo(stub, "GET", "/api/share/branding")).toHaveLength(0);
  });
});
