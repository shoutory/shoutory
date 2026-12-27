import { afterEach, describe, expect, it } from "vitest";
import {
  byText,
  callsTo,
  click,
  closeApp,
  confirmPassword,
  json,
  needsPasswordFor,
  openAdmin,
  pageOf,
  refusal,
  settle,
} from "../../test/support/app";

afterEach(closeApp);

const SUSPENSION = "/api/v1/admin/users/u2/suspension";
const user = (change: Record<string, unknown>) => ({
  id: "u2",
  name: "Mona Reader",
  email: "mona@example.test",
  created_at: "2026-11-01T09:00:00.000Z",
  last_sign_in_at: "2026-12-02T08:30:00.000Z",
  suspended_at: null,
  ...change,
});
const withUsers = (rows: unknown[]) => ({ lifecycle: { users: pageOf(rows) } });
const SUSPENDED = "2026-12-01T00:00:00Z";
const PASSWORD_LINK = "/api/v1/admin/users/u2/password-link";
const noMail = () => ({
  ...withUsers([user({})]),
  signUpMode: () => json({ data: { open: true, admin: true, mail: false } }),
});
const keep = (api: ReturnType<typeof needsPasswordFor>) => ({
  lifecycle: { ...api.lifecycle, users: pageOf([user({})]) },
});

describe("the operator's users", () => {
  it("lists each user with status and last sign-in in the reader's own zone, or Never", async () => {
    localStorage.setItem("shoutory.zone", "Asia/Riyadh");
    const idle = user({ id: "u3", name: "Idle Person", last_sign_in_at: null, suspended_at: SUSPENDED });
    const { host } = await openAdmin("/admin/users", withUsers([user({}), idle]));
    const first = host.querySelector('[data-testid="user-u2"]') as HTMLElement;
    const second = host.querySelector('[data-testid="user-u3"]') as HTMLElement;
    expect(first.getAttribute("data-state")).toBe("active");
    expect(first.querySelector('[data-testid="last-sign-in"]')?.textContent).toMatch(
      /December 2, 2026.*11:30.*GMT\+3/,
    );
    expect(second.getAttribute("data-state")).toBe("suspended");
    expect(second.querySelector('[data-testid="last-sign-in"]')?.textContent).toBe("Never");
  });

  it("offers no impersonation and shows an empty state when there are no users", async () => {
    const { host } = await openAdmin("/admin/users", withUsers([]));
    expect(host.textContent).toMatch(/No users/);
    expect(host.textContent).not.toMatch(/impersonat/i);
  });

  it("suspends after a confirmation and one password check with a keyed request", async () => {
    const stepped = needsPasswordFor("suspend", () => json({ data: { id: "u2", suspended: true } }));
    const { host, stub } = await openAdmin("/admin/users", {
      ...stepped,
      lifecycle: { ...stepped.lifecycle, users: pageOf([user({})]) },
    });
    click(host.querySelector('[data-testid="suspend-u2"]') as HTMLElement);
    await settle();
    expect(document.querySelector('[role="dialog"]')?.textContent).toMatch(/signed out everywhere/);
    click(byText(document.body, '[role="dialog"] button', "Suspend"));
    await settle();
    await confirmPassword();
    const posts = callsTo(stub, "POST", SUSPENSION);
    expect(posts.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
      { suspended: true },
      { suspended: true },
    ]);
    expect(new Headers(posts[0]?.[1]?.headers).get("Idempotency-Key")).toBeTruthy();
  });

  it("lifts a suspension with a keyed request and no confirmation", async () => {
    const { host, stub } = await openAdmin("/admin/users", withUsers([user({ suspended_at: SUSPENDED })]));
    click(host.querySelector('[data-testid="lift-u2"]') as HTMLElement);
    await settle();
    const posts = callsTo(stub, "POST", SUSPENSION);
    expect(posts.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([{ suspended: false }]);
    expect(new Headers(posts[0]?.[1]?.headers).get("Idempotency-Key")).toBeTruthy();
  });
});

describe("a password link for a user", () => {
  it.each([
    ["no mail, an active user", false, null, true],
    ["mail set", true, null, false],
    ["no mail, a suspended user", false, SUSPENDED, false],
    ["no mail, the admin's own row", false, null, false, "u1"],
  ])("offers a password link: %s", async (_name, mail, suspended, offered, id = "u2") => {
    const { host } = await openAdmin("/admin/users", {
      ...withUsers([user({ id, suspended_at: suspended })]),
      signUpMode: () => json({ data: { open: true, admin: true, mail } }),
    });
    expect(host.querySelector(`[data-testid="password-link-${id}"]`) !== null).toBe(offered);
  });

  it("offers no suspension on the admin's own row, which the server refuses", async () => {
    const { host } = await openAdmin("/admin/users", withUsers([user({ id: "u1" }), user({})]));
    expect(host.querySelector('[data-testid="suspend-u1"]')).toBeNull();
    expect(host.querySelector('[data-testid="suspend-u2"]')).not.toBeNull();
  });

  it("makes a password link after a password check and shows it once, ready to send", async () => {
    const link = "https://app.example.test/auth/admin#p.password-link-1";
    const answer = { link, expires_in_seconds: 3600 };
    const stepped = needsPasswordFor("passwordLink", () => json({ data: answer }, 201));
    const { host, stub } = await openAdmin("/admin/users", { ...noMail(), ...stepped, ...keep(stepped) });
    click(host.querySelector('[data-testid="password-link-u2"]') as HTMLElement);
    await settle();
    await confirmPassword();
    expect(callsTo(stub, "POST", PASSWORD_LINK)).toHaveLength(2);
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog.querySelector("input")?.value).toBe(link);
    expect(dialog.textContent).toMatch(/only once/i);
    expect(dialog.textContent).toContain("It works for 60 minutes.");
    click(byText(document.body, '[role="dialog"] button', "Done"));
    await settle();
    expect(document.body.innerHTML).not.toContain("password-link-1");
  });

  it.each([
    ["self", "This is your own account"],
    ["admin", "This person is an instance admin"],
    ["suspended", "This account is suspended"],
    ["sso", "This address signs in with a company account"],
    ["mail_set_up", "This server sends mail"],
  ])("a refused password link (%s) says why on the row", async (reason, words) => {
    const { host } = await openAdmin("/admin/users", {
      ...noMail(),
      lifecycle: {
        users: pageOf([user({})]),
        passwordLink: () => refusal("conflict", 409, { reason }),
      },
    });
    click(host.querySelector('[data-testid="password-link-u2"]') as HTMLElement);
    await settle();
    expect(host.querySelector('[data-testid="user-u2"]')?.textContent).toContain(words);
  });
});
