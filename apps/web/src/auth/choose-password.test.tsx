import { afterEach, describe, expect, it, vi } from "vitest";
import { byText, click, closeApp, openApp, refusal, settle, stubApi, type } from "../../test/support/app";

afterEach(() => {
  vi.restoreAllMocks();
  sessionStorage.clear();
  closeApp();
});

const ENDS = "This signs you out everywhere and turns off two-step sign-in, API keys and connected apps";

async function choose(api: Parameters<typeof stubApi>[0] = {}) {
  const stub = stubApi(api);
  const { host } = await openApp("/auth/choose-password#token=link-token-4f9a1c");
  const input = host.querySelector<HTMLInputElement>('input[name="password"]');
  if (!input) throw new Error("the page has no password field");
  type(input, "correct horse battery 7");
  const before = host.textContent;
  click(byText(host, "button", "Set new password"));
  await settle();
  return { host, stub, before };
}

describe("the choose-your-password page", () => {
  it("says what ends before the press, sets the password and offers sign-in", async () => {
    const { host, stub, before } = await choose();
    expect(before).toContain(ENDS);
    const [, init] = stub.mock.calls.find(([path]) => path.includes("choose-password")) ?? [];
    expect(JSON.parse(String(init?.body))).toEqual({
      token: "link-token-4f9a1c",
      newPassword: "correct horse battery 7",
    });
    expect(host.textContent).toContain("Your password is set. You can sign in with it.");
    expect(byText(host, "a", "Sign in").getAttribute("href")).toBe("/sign-in");
  });

  it("a dead link says so and offers a new one", async () => {
    const { host } = await choose({ choosePassword: () => refusal("link_unusable", 400) });
    expect(host.textContent).toContain("This link cannot be used");
    expect(byText(host, "a", "Send a new link").getAttribute("href")).toBe("/forgot");
  });
});
