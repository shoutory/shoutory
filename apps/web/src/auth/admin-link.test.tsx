import { afterEach, describe, expect, it, vi } from "vitest";
import { click, closeApp, json, openApp, refusal, settle, stubApi, type } from "../../test/support/app";

afterEach(() => {
  vi.restoreAllMocks();
  closeApp();
});

const signedOut = () => stubApi({ session: () => refusal("unauthenticated", 401) });

const writes = (stub: ReturnType<typeof stubApi>) =>
  stub.mock.calls.filter(([, init]) => (init?.method ?? "GET") !== "GET");

// [who opens which link, the sign-in state, the address, the inputs the page asks for]
const FORMS = [
  ["a new admin, signed out", signedOut, "/auth/admin#a.link-token-1", ["name", "email", "password"]],
  ["a signed-in person", () => stubApi(), "/auth/admin#a.link-token-1", []],
  ["a lost password", () => stubApi(), "/auth/admin#r.link-token-1", ["password"]],
] as const;

describe("the admin link page", () => {
  it.each(FORMS)(
    "opening it as %s shows the form and changes nothing",
    async (_name, stubbed, path, names) => {
      const stub = stubbed();
      const { host } = await openApp(path);
      const inputs = [...host.querySelectorAll("form input")].map((input) => input.getAttribute("name"));
      expect(inputs).toEqual(names);
      expect(host.querySelector('[data-testid="admin-link-submit"]')).not.toBeNull();
      expect(writes(stub)).toEqual([]);
    },
  );

  it("without a token it names the command that prints a new link", async () => {
    signedOut();
    const { host } = await openApp("/auth/admin");
    expect(host.querySelector("code")?.textContent).toBe(
      "docker compose -f docker/compose.yml run --rm shoutory admin link",
    );
    expect(host.querySelector("form")).toBeNull();
  });

  // A narrow screen would otherwise break after a hyphen; a space between two words is copied as typed.
  it("holds each word of the command whole, so it breaks only at a space and copies as one line", async () => {
    signedOut();
    const { host } = await openApp("/auth/admin");
    const code = host.querySelector("code");
    const words = [...(code?.querySelectorAll("span.whitespace-nowrap") ?? [])];
    expect(words.map((word) => word.textContent)).toEqual(code?.textContent?.split(" "));
    expect(code?.className).not.toMatch(/wrap-anywhere|break-all|whitespace-pre/);
    expect(code?.textContent).not.toContain("\n");
  });
});

const NEW_ADMIN = { name: "Sam Sample", email: "new@example.test", password: "correct horse battery 7" };

async function press(
  answer: () => Response | Promise<Response>,
  path: string,
  fields: Record<string, string>,
) {
  const stub = stubApi({ session: () => refusal("unauthenticated", 401), adminLink: answer });
  const { host } = await openApp(path);
  for (const [name, value] of Object.entries(fields)) {
    const input = host.querySelector<HTMLInputElement>(`input[name="${name}"]`);
    if (!input) throw new Error(`the page has no input named "${name}"`);
    type(input, value);
  }
  click(host.querySelector<HTMLElement>('[data-testid="admin-link-submit"]') as HTMLElement);
  await settle();
  return { host, sent: writes(stub).length };
}

// [what the server answers, the answer, what the page then says]
const ANSWERS = [
  ["done", () => json({ status: true }), /this account is now an admin/i],
  ["the address is taken", () => refusal("conflict", 409), /already has an account.*link still works/i],
  ["the link is unusable", () => refusal("link_unusable", 400), /this link cannot be used/i],
  [
    "the password is refused",
    () => refusal("validation_failed", 400, { reason: "password_breached" }),
    /that password is not accepted/i,
  ],
  [
    "the domain signs in through its company",
    () => refusal("sso_required", 403),
    /signs in with a company account.*link still works/i,
  ],
] as const;

describe("using the admin link with no clear answer", () => {
  it.each([
    [
      "the answer is lost",
      () => Promise.reject(new TypeError("Failed to fetch")),
      "/auth/admin#a.link-token-1",
    ],
    ["the server fails", () => refusal("internal_error", 500), "/auth/admin#r.link-token-1"],
  ])("does not say nothing changed when %s", async (_name, answer, path) => {
    const fields: Record<string, string> = path.includes("#r.")
      ? { password: NEW_ADMIN.password }
      : NEW_ADMIN;
    const { host } = await press(answer, path, fields);
    expect(host.textContent).toContain("We could not confirm whether this was done");
    expect(host.textContent).toContain("Try signing in before you use the link again");
    expect(host.textContent).not.toContain("Nothing was changed");
  });
});

describe("using the admin link", () => {
  it.each(ANSWERS)("says what happened when %s", async (_name, answer, words) => {
    const { host, sent } = await press(answer, "/auth/admin#a.link-token-1", NEW_ADMIN);
    expect([sent, host.textContent]).toEqual([1, expect.stringMatching(words)]);
  });

  it("a password link only sets a password: it names no admin right and no command", async () => {
    const fields = { password: NEW_ADMIN.password };
    const { host } = await press(() => json({ status: true }), "/auth/admin#p.link-token-1", fields);
    expect(host.querySelector("h1")?.textContent).toBe("Choose your password");
    expect(host.textContent).toContain("Your password is set. You can sign in with it.");
    expect(host.textContent).not.toMatch(/admin/i);
  });

  it("a dead password link sends the person back to the admin", async () => {
    const fields = { password: NEW_ADMIN.password };
    const used = () => refusal("link_unusable", 400);
    const { host } = await press(used, "/auth/admin#p.link-token-1", fields);
    expect(host.textContent).toContain("Ask the admin who sent it for a new one.");
    expect(host.querySelector("code")).toBeNull();
  });

  it("before the press a password link says what it does", async () => {
    signedOut();
    const { host } = await openApp("/auth/admin#p.link-token-1");
    expect(host.textContent).toContain("sets a new password");
    expect(host.textContent).not.toMatch(/makes it an admin/);
  });

  it("a dead recovery link names the command for one address, under a title of recovery", async () => {
    const fields = { password: NEW_ADMIN.password };
    const used = () => refusal("link_unusable", 400);
    const { host } = await press(used, "/auth/admin#r.link-token-1", fields);
    expect(host.querySelector("code")?.textContent).toBe(
      "docker compose -f docker/compose.yml run --rm shoutory admin link --email <address>",
    );
    expect(host.querySelector("h1")?.textContent).toBe("Recover an account");
  });
});
