import { afterEach, describe, expect, it } from "vitest";
import { byText, click, closeApp, openApp, refusal, settle, stubApi } from "../../test/support/app";

afterEach(closeApp);

const PATH = "/auth/email-change#token=mailed-token-1";
const writes = (stub: ReturnType<typeof stubApi>) =>
  stub.mock.calls.filter(([, init]) => (init?.method ?? "GET") !== "GET");

describe("the page a confirmation link opens", () => {
  it("changes nothing when opened, and takes the token out of the address", async () => {
    const stub = stubApi();
    const { host, router } = await openApp(PATH);
    expect(byText(host, "button", "Confirm the new address")).toBeDefined();
    expect(writes(stub)).toHaveLength(0);
    expect(router.state.location.hash).toBe("");
  });

  it("sends the token once when the button is pressed and says the change is made", async () => {
    const stub = stubApi();
    const { host } = await openApp(PATH);
    click(byText(host, "button", "Confirm the new address"));
    await settle();
    expect(writes(stub).map(([path, init]) => [path, JSON.parse(String(init?.body))])).toEqual([
      ["/api/auth/email-change/confirm", { token: "mailed-token-1" }],
    ]);
    const statuses = [...host.querySelectorAll('[role="status"]')].map((node) => node.textContent).join(" ");
    expect(statuses).toMatch(/address was changed/i);
  });

  it.each([
    ["with no session", () => refusal("unauthenticated", 401)],
    ["signed in as someone else", () => refusal("forbidden", 403, { reason: "other_account" })],
  ])("%s says to sign in with the present address and open the link again", async (_name, answer) => {
    stubApi({ emailChangeConfirm: answer });
    const { host } = await openApp(PATH);
    click(byText(host, "button", "Confirm the new address"));
    await settle();
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(
      /sign in with your present address.*open the link again/i,
    );
    expect(byText<HTMLAnchorElement>(host, "a", "Sign in").getAttribute("href")).toBe("/sign-in");
  });

  it("a used or expired link says so and points to the security page", async () => {
    stubApi({ emailChangeConfirm: () => refusal("link_unusable", 400) });
    const { host } = await openApp(PATH);
    click(byText(host, "button", "Confirm the new address"));
    await settle();
    expect(host.textContent).toContain("This link cannot be used");
    const again = byText<HTMLAnchorElement>(host, "a", "Ask again from Account security");
    expect(again.getAttribute("href")).toBe("/account/security");
  });
});
