import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeApp, json, openApp, refusal, settle, stubApi } from "../../../../test/support/app";

// The page a one-time upload link opens for the person behind it: it says what the link takes, checks the file before
// spending the link, and says "done" only when the server did.
const TOKEN = "upload_link_token_for_tests_0123456789";
const link = (change: Record<string, unknown> = {}) => ({
  state: "ready",
  file_name: "cover.png",
  content_type: "image/png",
  size_bytes: 10,
  expires_at: "2099-12-01T10:00:00.000Z",
  ...change,
});

function stub(setup: { read?: () => Response; put?: () => Response } = {}) {
  stubApi();
  const sent: unknown[] = [];
  const inner = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      const { pathname } = new URL(path, "http://same-origin.invalid");
      if (pathname === "/api/me/upload-link") return setup.read?.() ?? json({ data: link() });
      if (pathname !== `/api/v1/uploads/${TOKEN}`) return inner(path, init);
      sent.push(init?.body);
      return setup.put?.() ?? json({ data: { id: "m1" } });
    }),
  );
  return sent;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  closeApp();
});

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const open = (locale: "en" | "ar" = "en") => openApp(`/uploads/${TOKEN}`, locale);
const shown = () => document.body.textContent ?? "";
const choose = async (size: number, type = "image/png") => {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  const file = new File([new Uint8Array(size)], "cover.png", { type });
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await settle();
  return file;
};

describe("sending a file through an upload link", () => {
  it("says what the link takes and says done only after the server answered", async () => {
    const sent = stub();
    await open();
    expect(byId("upload-name")?.querySelector("bdi")?.getAttribute("dir")).toBe("auto");
    expect(byId("upload-name")?.className).toContain("wrap-anywhere");
    expect(shown()).toContain("image/png");
    expect(byId("upload-done")).toBeNull();
    const file = await choose(10);
    expect(sent).toEqual([file]);
    expect(byId("upload-done")).not.toBeNull();
  });

  it.each([
    ["too large", 11, "image/png", "upload-too-large"],
    ["of another type", 5, "image/gif", "upload-wrong-type"],
    ["smaller than the file the link was made for", 9, "image/png", "upload-other-size"],
  ])("sends nothing when the file is %s", async (_case, size, type, id) => {
    const sent = stub();
    await open();
    await choose(size, type);
    expect(sent).toEqual([]);
    expect(byId(id)).not.toBeNull();
    expect(byId("upload-pick")).not.toBeNull();
  });

  it.each([
    ["too large", "payload_too_large", 413, "upload-refused-size"],
    ["of another type", "unsupported_media_type", 415, "upload-refused-type"],
    ["refused for a link that no longer works", "not_found", 404, "upload-unknown"],
  ])("says the link is spent when the server finds the file %s", async (_case, code, status, id) => {
    stub({ put: () => refusal(code, status) });
    await open();
    await choose(10);
    expect(byId(id)).not.toBeNull();
    expect(byId("upload-pick")).toBeNull();
    expect(byId("upload-done")).toBeNull();
  });
});

describe("an upload on its way", () => {
  it("shows a progress mark until the server answers", async () => {
    stub({ put: () => new Promise<Response>(() => undefined) as never });
    await open();
    expect(document.querySelector("progress")).toBeNull();
    await choose(10);
    expect(document.querySelector("progress")?.getAttribute("aria-label")).toBe("Uploading…");
  });
});

describe("an upload that cannot be confirmed", () => {
  it("says to ask the app to check before the file is sent again", async () => {
    stub({ put: () => refusal("internal_error", 500) });
    await open();
    await choose(10);
    expect(shown()).toContain("Ask the app to check before you send it again");
  });

  it("says the same of a link found used", async () => {
    stub({ read: () => json({ data: link({ state: "used" }) }) });
    await open();
    expect(byId("upload-used")?.textContent).toContain("Ask the app to check whether the file arrived");
  });

  it.each([
    ["the upload is done", {}, "upload-done"],
    ["the server refuses the file", { put: () => refusal("payload_too_large", 413) }, "upload-refused-size"],
  ])("moves focus to the message when %s", async (_case, setup, id) => {
    stub(setup);
    await open();
    await choose(10);
    expect(document.activeElement).toBe(byId(id));
  });
});

describe("a link that cannot be used", () => {
  it.each([
    ["used", "upload-used"],
    ["expired", "upload-expired"],
  ])("says it is %s", async (state, id) => {
    stub({ read: () => json({ data: link({ state }) }) });
    await open();
    expect(byId(id)).not.toBeNull();
    expect(byId("upload-pick")).toBeNull();
  });

  it("says the same of an unknown link and of someone else's", async () => {
    stub({ read: () => refusal("not_found", 404) });
    await open();
    expect(byId("upload-unknown")).not.toBeNull();
  });

  it("is worded in Arabic", async () => {
    stub({ read: () => json({ data: link({ state: "used" }) }) });
    await open("ar");
    expect(byId("upload-used")?.textContent).toContain("استُخدم");
  });
});
