import { afterEach, describe, expect, it } from "vitest";
import {
  byText,
  click,
  closeApp,
  json,
  openApp,
  refusal,
  settle,
  stubApi,
  type,
} from "../../test/support/app";

afterEach(closeApp);

const PATH = "/account/security";
const NEW = "new.person@example.test";
const google = () => json([{ id: "google", name: "Google" }]);
const linked = () =>
  json({ accounts: [{ id: "a1", provider: "google", linked_at: "2026-11-01T10:00:00Z" }], can_unlink: true });
const block = (host: ParentNode) => {
  const found = host.querySelector<HTMLElement>('section[aria-labelledby="change-email-heading"]');
  if (!found) throw new Error("the page has no block for the sign-in email");
  return found;
};
const askedFor = (stub: ReturnType<typeof stubApi>) =>
  stub.mock.calls.filter(([path]) => path === "/api/auth/email-change");

async function ask(answer?: () => Response) {
  const stub = stubApi(answer ? { emailChange: answer } : {});
  const { host } = await openApp(PATH);
  const input = block(host).querySelector<HTMLInputElement>('input[name="newEmail"]');
  if (!input) throw new Error("the block has no field for the new address");
  type(input, NEW);
  click(byText(block(host), "button", "Send the confirmation link"));
  await settle();
  return { stub, host };
}

describe("the sign-in email on the security screen", () => {
  // The address is new at every run of the pictures, which cover it by this name.
  it("holds the current address in an element the pictures can cover", async () => {
    stubApi();
    const { host } = await openApp(PATH);
    expect(block(host).querySelector('[data-testid="change-email-current"]')?.textContent).toBe(
      "person@example.test",
    );
  });

  it("gives the new address field the width of the password fields", async () => {
    stubApi();
    const { host } = await openApp(PATH);
    // What would make a field narrower than the page: shrinking to its content, or a largest width.
    const narrowed = (name: string) => {
      let element = host.querySelector(`main input[name="${name}"]`)?.parentElement;
      if (!element) throw new Error(`no field ${name}`);
      for (; element && element.tagName !== "MAIN"; element = element.parentElement) {
        if (/(^|\s)(items-start|max-w-\S+)(\s|$)/.test(element.className)) return true;
      }
      return false;
    };
    expect([narrowed("currentPassword"), narrowed("newEmail")]).toEqual([false, false]);
  });
});

describe("asking for a new sign-in email", () => {
  it("names the sign-ins that stay and the invitations that stop before anything is sent", async () => {
    const stub = stubApi({ socialAccounts: linked, socialProviders: google });
    const { host } = await openApp(PATH);
    const words = block(host).textContent ?? "";
    expect(words).toContain("person@example.test");
    expect(words).toContain("Google");
    expect(words).toMatch(/API keys/);
    expect(words).toMatch(/invitations sent to your old address stop working/i);
    expect(askedFor(stub)).toHaveLength(0);
  });
});

describe("the linked sign-ins beside a new sign-in email", () => {
  it("joins the linked sign-ins as the language joins a list", async () => {
    const two = () =>
      json({
        accounts: ["google", "github"].map((provider, at) => ({
          id: `a${at}`,
          provider,
          linked_at: "2026-11-01T10:00:00Z",
        })),
        can_unlink: true,
      });
    const providers = () =>
      json([
        { id: "google", name: "Google" },
        { id: "github", name: "GitHub" },
      ]);
    stubApi({ socialAccounts: two, socialProviders: providers });
    const { host } = await openApp(PATH);
    expect(block(host).textContent).toContain("Signing in with Google and GitHub stays linked");
  });

  it("says that it could not check which sign-ins are linked", async () => {
    stubApi({ socialAccounts: () => refusal("internal_error", 500) });
    const { host } = await openApp(PATH);
    await settle();
    expect(block(host).textContent).toMatch(/could not check which other sign-ins are linked/i);
  });
});

describe("sending the new sign-in email", () => {
  it("sends the new address once and says that the old one stays until the link is confirmed", async () => {
    const { stub, host } = await ask();
    expect(askedFor(stub).map(([, init]) => JSON.parse(String(init?.body)))).toEqual([{ newEmail: NEW }]);
    expect(block(host).querySelector('[role="status"]')?.textContent).toMatch(/until you confirm/i);
  });

  it.each([
    [
      // The server answers alike for the address held and the one asked for.
      "an address the company sign-in manages",
      () => refusal("sso_required", 403),
      /your current address or the new one/i,
    ],
    [
      "an account with no password",
      () => refusal("forbidden", 403, { reason: "no_password" }),
      /set a password first/i,
    ],
    [
      "the address the account already has",
      () => refusal("validation_failed", 400, { reason: "same_address" }),
      /already your sign-in email/i,
    ],
    ["too many requests", () => refusal("too_many_requests", 429), /few minutes/i],
  ])("%s has its own words", async (_name, answer, words) => {
    const { host } = await ask(answer);
    expect(block(host).querySelector('[role="alert"]')?.textContent).toMatch(words);
  });
});
