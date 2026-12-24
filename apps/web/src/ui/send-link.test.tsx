import { afterEach, describe, expect, it, vi } from "vitest";
import { byText, click, closeApp, mount, settle } from "../../test/support/app";
import { SendLink } from "./send-link";

const LINK = "https://links.example.test/invite#abc_DEF-123";
const MESSAGE = "You are invited to Acme & Sons. Join here:";

afterEach(async () => {
  await closeApp();
  vi.unstubAllGlobals();
});

function open(browser: { writeText?: () => Promise<void>; share?: () => Promise<void> } = {}) {
  vi.stubGlobal("navigator", {
    userAgent: navigator.userAgent,
    ...(browser.writeText ? { clipboard: { writeText: browser.writeText } } : {}),
    ...(browser.share ? { share: browser.share } : {}),
  });
  return mount(<SendLink link={LINK} message={MESSAGE} />);
}

const field = (host: Element) => host.querySelector<HTMLInputElement>("input[readonly]");
const hrefs = (host: Element) => [...host.querySelectorAll("a")].map((a) => new URL(a.href));
const button = (host: Element, words: string) =>
  [...host.querySelectorAll("button")].find((one) => one.textContent?.trim() === words);

describe("sending a link", () => {
  it("shows it in a left-to-right field that holds the focus", () => {
    const host = open();
    expect(field(host)?.value).toBe(LINK);
    expect(field(host)?.dir).toBe("ltr");
    expect(document.activeElement).toBe(field(host));
  });

  it("hands three apps the sentence with the link, encoded, telling none where it came from", () => {
    const host = open();
    const [whatsapp, telegram, mail] = hrefs(host);
    expect([whatsapp?.host, whatsapp?.searchParams.get("text")]).toEqual(["wa.me", `${MESSAGE}\n${LINK}`]);
    expect([telegram?.host, telegram?.searchParams.get("url"), telegram?.searchParams.get("text")]).toEqual([
      "t.me",
      LINK,
      MESSAGE,
    ]);
    expect(mail?.href).toBe(`mailto:?body=${encodeURIComponent(`${MESSAGE}\r\n${LINK}`)}`);
    for (const anchor of host.querySelectorAll("a")) expect(anchor.rel).toBe("noopener noreferrer");
  });

  it("copies the link and says so", async () => {
    const writeText = vi.fn(async () => undefined);
    const host = open({ writeText });
    click(byText(host, "button", "Copy link"));
    await settle();
    expect(writeText).toHaveBeenCalledWith(LINK);
    expect(host.querySelector('[role="status"]')?.textContent).toBe("Copied.");
  });

  it("keeps the field when the clipboard is refused, and offers no copy where there is none", async () => {
    const refused = open({
      writeText: async () => Promise.reject(new DOMException("no", "NotAllowedError")),
    });
    click(byText(refused, "button", "Copy link"));
    await settle();
    expect(refused.querySelector('[role="status"]')?.textContent).toMatch(/could not copy/i);
    expect(field(refused)?.value).toBe(LINK);
    await closeApp();
    const host = open();
    expect(button(host, "Copy link")).toBeUndefined();
    expect(field(host)?.value).toBe(LINK);
  });

  it("offers the share sheet only where the browser has one, and a closed sheet says nothing", async () => {
    expect(button(open(), "Share")).toBeUndefined();
    await closeApp();
    const share = vi.fn(async () => Promise.reject(new DOMException("closed", "AbortError")));
    const host = open({ share });
    click(byText(host, "button", "Share"));
    await settle();
    expect(share).toHaveBeenCalledWith({ text: MESSAGE, url: LINK });
    expect(host.querySelector('[role="status"]')?.textContent).toBe("");
  });
});
