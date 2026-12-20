import { afterEach, describe, expect, it, vi } from "vitest";
import { byText, click, closeApp, openApp, refusal, settle, stubApi, type } from "../../test/support/app";

afterEach(closeApp);

function code(host: ParentNode): HTMLInputElement {
  const input = host.querySelector<HTMLInputElement>('input[name="code"]');
  if (!input) throw new Error('the page has no input named "code"');
  return input;
}

async function verify(path: string, api: Parameters<typeof stubApi>[0] = {}, value = "123456") {
  const stub = stubApi(api);
  const opened = await openApp(path);
  type(code(opened.host), value);
  click(byText(opened.host, "button", "Verify"));
  await settle();
  return { ...opened, stub };
}
const callsTo = (stub: ReturnType<typeof stubApi>, name: string) =>
  stub.mock.calls.filter(([path]) => path.includes(name));

describe("after the challenge succeeds (security floor)", () => {
  it.each([
    ["a path on this origin", "/w/w2", "/w/w2"],
    ["a protocol-relative URL", "//evil.example.test", "/o/o1"],
    ["a backslash form", "/\\evil.example.test", "/o/o1"],
    ["an absolute URL", "https://evil.example.test/x", "/o/o1"],
  ])("return-to as %s lands on %s", async (_name, value, lands) => {
    const { router } = await verify(`/mfa?return-to=${encodeURIComponent(value)}`);
    // The start page picks the organization after its own request, so the landing page is waited for.
    await vi.waitFor(() => expect(router.state.location.pathname).toBe(lands));
  });
});

describe("after the challenge of an app's authorization request", () => {
  it("goes back to the server's authorize address as a browser navigation", async () => {
    const assign = vi.spyOn(window.location, "assign").mockImplementation(() => undefined);
    const authorize =
      "/api/auth/oauth2/authorize?client_id=app-1&redirect_uri=https%3A%2F%2Fc.example.test%2Fcb&sig=s";
    await verify(`/mfa?return-to=${encodeURIComponent(authorize)}`);
    expect(assign).toHaveBeenCalledWith(authorize);
  });
});

describe("the challenge failures", () => {
  it.each([
    ["a wrong code", "invalid_credentials", 401, /code is not right/i],
    ["an expired challenge", "unauthenticated", 401, /expired/i],
    ["too many attempts", "too_many_requests", 429, /few minutes/i],
    ["a closed challenge (400)", "validation_failed", 400, /expired/i],
  ])("%s says so and stays on /mfa", async (_name, errorCode, status, words) => {
    const { host, router } = await verify("/mfa", { verifyTotp: () => refusal(errorCode, status) });
    expect(router.state.location.pathname).toBe("/mfa");
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(words);
  });

  it("an expired challenge offers to start again at /sign-in", async () => {
    const { host } = await verify("/mfa", { verifyTotp: () => refusal("unauthenticated", 401) });
    expect(byText(host, "a", "Start again").getAttribute("href")).toBe("/sign-in");
  });
});

describe("a code typed with Arabic digits", () => {
  it("goes to the server in ASCII digits", async () => {
    const { stub } = await verify("/mfa", {}, "١٢٣ ۴۵۶");
    const [, init] = callsTo(stub, "verify-totp")[0] ?? [];
    expect(JSON.parse(String(init?.body))).toEqual({ code: "123456" });
  });
});

describe("the examples the code field shows", () => {
  it.each([
    ["en" as const, false, "123456"],
    ["en" as const, true, "abc12-def34"],
    ["ar" as const, false, "123456"],
    ["ar" as const, true, "abc12-def34"],
  ])("%s, recovery %s: shows %s", async (locale, recovery, expected) => {
    stubApi();
    const { host } = await openApp("/mfa", locale);
    if (recovery) click(host.querySelector("form + div button") as HTMLElement);
    expect(code(host).placeholder).toBe(expected);
  });
});

describe("the recovery code", () => {
  it("is a toggle: the code goes to the recovery route instead of the TOTP route", async () => {
    const stub = stubApi();
    const { host } = await openApp("/mfa");
    click(byText(host, "button", "Use a recovery code"));
    type(code(host), "abcde-12345");
    click(byText(host, "button", "Verify"));
    await settle();
    const [, init] = callsTo(stub, "verify-backup-code")[0] ?? [];
    expect(JSON.parse(String(init?.body))).toEqual({ code: "abcde-12345" });
    expect(callsTo(stub, "verify-totp")).toHaveLength(0);
  });

  it("the TOTP code goes to its route as {code} with the client header", async () => {
    const { stub } = await verify("/mfa");
    const [, init] = callsTo(stub, "verify-totp")[0] ?? [];
    expect(JSON.parse(String(init?.body))).toEqual({ code: "123456" });
    expect(new Headers(init?.headers).get("X-Shoutory-Client")).toBe("web");
  });
});
