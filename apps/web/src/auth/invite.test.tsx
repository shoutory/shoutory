import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import {
  byText,
  click,
  closeApp,
  json,
  openApp,
  PEEKED,
  refusal,
  settle,
  stubApi,
  type,
} from "../../test/support/app";

afterEach(() => {
  closeApp();
  sessionStorage.clear();
});

const TOKEN = `invitetoken${"a".repeat(32)}`;
const PATH = `/invite#${TOKEN}`;
const JOINED = "0190a000-0000-7000-8000-000000000002";
const ASK = "Ask the person who invited you for a new invitation.";
const refused = (code: string, status: number, details?: Record<string, string>) =>
  json({ error: { code, message: "words the user must never see", details, requestId: "req-42" } }, status);
const signedOut = { session: () => refusal("unauthenticated", 401) };
const callsTo = (stub: ReturnType<typeof stubApi>, name: string) =>
  stub.mock.calls.filter(([path]) => path.includes(name));
const accept = (host: ParentNode) => byText(host, "button", "Accept invitation");

describe("the invitation page (security floor)", () => {
  it("opens with no accept call, sends the token only in the body of one POST on press, and joins the workspace", async () => {
    const stub = stubApi({ acceptInvitation: () => json({ data: { workspace_id: JOINED } }) });
    const { host, router } = await openApp(PATH);
    expect(callsTo(stub, "invitations/accept")).toHaveLength(0);
    expect(document.title).not.toContain(TOKEN);
    expect([...host.querySelectorAll("a")].every((link) => !link.href.includes(TOKEN))).toBe(true);
    click(accept(host));
    await settle();
    const [path, init] = callsTo(stub, "invitations/accept")[0] ?? [];
    expect(callsTo(stub, "invitations/accept")).toHaveLength(1);
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ token: TOKEN });
    expect(path).not.toContain(TOKEN);
    expect(router.state.location.pathname).toBe(`/w/${JOINED}`);
  });

  it("the sign-up opened from it sends the invitation's token in the body alone", async () => {
    const stub = stubApi(signedOut);
    const { host, router } = await openApp(PATH);
    click(byText(host, "a", "Create account"));
    await settle();
    for (const [name, value] of [
      ["name", "New Person"],
      ["email", "new@example.test"],
      ["password", "correct horse battery 7"],
    ] as const) {
      type(host.querySelector(`input[name="${name}"]`) as HTMLInputElement, value);
    }
    click(byText(host, "button", "Create account"));
    await settle();
    expect(router.state.location.search).not.toContain(TOKEN);
    const [, init] = callsTo(stub, "sign-up/email")[0] ?? [];
    expect(JSON.parse(String(init?.body))).toMatchObject({ invitation_token: TOKEN });
  });
});

describe("the invitation page, signed out or with a bad link", () => {
  it("signed out it opens without a redirect: sign in carries the page, create account carries nothing", async () => {
    const stub = stubApi(signedOut);
    const { host, router } = await openApp(PATH);
    expect(router.state.location).toMatchObject({ pathname: "/invite", hash: "" });
    expect(callsTo(stub, "invitations/accept")).toHaveLength(0);
    const signIn = byText<HTMLAnchorElement>(host, "a", "Sign in");
    expect(new URL(signIn.href, "http://x.invalid").searchParams.get("return-to")).toBe("/invite");
    expect(byText<HTMLAnchorElement>(host, "a", "Create account").getAttribute("href")).toBe("/sign-up");
    expect(host.textContent).toMatch(/open the invitation link again/i);
  });

  it.each(["short", "t".repeat(44)])(
    "the malformed token %j shows the unknown-link copy and calls nothing",
    async (bad) => {
      const stub = stubApi();
      const { host } = await openApp(`/invite#${bad}`);
      expect(host.textContent).toContain("We cannot find this invitation");
      expect(callsTo(stub, "invitations/accept")).toHaveLength(0);
      expect(callsTo(stub, "invite/peek")).toHaveLength(0);
    },
  );
});

// What the page sends on a press, after it was opened at `path`.
async function sentFrom(path: string): Promise<unknown> {
  const stub = stubApi({ acceptInvitation: () => refusal("service_unavailable", 503) });
  const { host } = await openApp(path);
  click(accept(host));
  await settle();
  const body = JSON.parse(String(callsTo(stub, "invitations/accept")[0]?.[1]?.body ?? "null"));
  closeApp();
  return body;
}
const OTHER = `othertoken${"c".repeat(33)}`;

describe("the invitation this tab opened", () => {
  it("is kept for the return without the fragment, and a second link replaces it", async () => {
    expect(await sentFrom(PATH)).toEqual({ token: TOKEN });
    expect(await sentFrom("/invite")).toEqual({ token: TOKEN });
    expect(await sentFrom(`/invite#${OTHER}`)).toEqual({ token: OTHER });
    expect(await sentFrom("/invite")).toEqual({ token: OTHER });
  });

  it("is replaced by a second link while the page is open", async () => {
    const stub = stubApi({ acceptInvitation: () => refusal("service_unavailable", 503) });
    const { host, router } = await openApp(PATH);
    await act(() => router.navigate(`/invite#${OTHER}`));
    await settle();
    click(accept(host));
    await settle();
    expect(JSON.parse(String(callsTo(stub, "invitations/accept")[0]?.[1]?.body))).toEqual({ token: OTHER });
  });

  it.each([
    ["joining", false, () => json({ data: { workspace_id: JOINED } })],
    ["an expired link", false, () => refused("invitation_unusable", 410, { reason: "expired" })],
    ["an unknown link", false, () => refused("not_found", 404)],
    ["being a member already", false, () => refused("conflict", 409, { reason: "already_member" })],
    ["another account's link", true, () => refused("forbidden", 403, { reason: "email_mismatch" })],
    ["a failure of the server", true, () => refusal("service_unavailable", 503)],
  ])("after %s the token is still held: %s", async (_name, held, answer) => {
    stubApi({ acceptInvitation: answer });
    const { host } = await openApp(PATH);
    click(accept(host));
    await settle();
    expect(Object.values({ ...sessionStorage }).includes(TOKEN)).toBe(held);
  });

  it("is forgotten on a sign out from the account menu", async () => {
    await sentFrom(PATH);
    stubApi();
    const { host } = await openApp("/w/w1");
    click(byText(host, "button", "Account"));
    await settle();
    click(byText(document.body, "button", "Sign out"));
    await settle();
    expect(Object.values({ ...sessionStorage }).includes(TOKEN)).toBe(false);
  });
});

const peeked = (data: Record<string, unknown>) => () => json({ data });

describe("what the link says before the person joins", () => {
  it("names the workspace, the role and the address, sending the token only in the body of the read", async () => {
    const stub = stubApi(signedOut);
    const { host } = await openApp(PATH);
    expect(host.textContent).toContain("You are invited to join Client Desk as Editor.");
    expect(host.textContent).toContain("The invitation is for invited@example.test.");
    const [path, init] = callsTo(stub, "invite/peek")[0] ?? [];
    expect(path).not.toContain(TOKEN);
    expect([init?.method, JSON.parse(String(init?.body))]).toEqual([
      "POST",
      { kind: "workspace", token: TOKEN },
    ]);
  });

  it("names a role the workspace made by its own name", async () => {
    stubApi({ peekInvitation: peeked({ ...PEEKED, role: "proof", role_name: "Proof reader" }) });
    const { host } = await openApp(PATH);
    expect(host.textContent).toContain("as Proof reader.");
  });

  it.each([
    ["expired", "This invitation has expired"],
    ["revoked", "This invitation was withdrawn"],
    ["unknown", "We cannot find this invitation"],
  ])("a link that is %s says so with no button, and the tab forgets it", async (state, words) => {
    stubApi({ peekInvitation: peeked({ state }) });
    const { host } = await openApp(PATH);
    expect(host.textContent).toContain(words);
    expect(host.textContent).toContain(ASK);
    expect(host.textContent).not.toContain("Accept invitation");
    expect(Object.values({ ...sessionStorage }).includes(TOKEN)).toBe(false);
  });
});

describe("a link that cannot show the invitation now", () => {
  it.each([
    ["signed out", signedOut, "Sign in", "/sign-in"],
    ["signed in", {}, "Go to the start page", "/"],
  ])("a used link, %s, offers the way on", async (_name, session, label, href) => {
    stubApi({ ...session, peekInvitation: peeked({ state: "used" }) });
    const { host } = await openApp(PATH);
    expect(host.textContent).toContain("This invitation was already used");
    expect(byText<HTMLAnchorElement>(host, "a", label).getAttribute("href")).toBe(href);
  });

  it("after too many looks says to try again in a few minutes, and keeps the token", async () => {
    stubApi({ peekInvitation: () => refusal("too_many_requests", 429) });
    const { host } = await openApp(PATH);
    expect(host.textContent).toContain("Try again in a few minutes");
    expect(host.textContent).not.toContain("Accept invitation");
    expect(Object.values({ ...sessionStorage }).includes(TOKEN)).toBe(true);
  });

  it("a read that failed on the server offers to read again", async () => {
    let down = true;
    stubApi({
      peekInvitation: () => (down ? refusal("service_unavailable", 503) : json({ data: PEEKED })),
    });
    const { host } = await openApp(PATH);
    down = false;
    click(byText(host, "button", "Retry"));
    await settle();
    expect(host.textContent).toContain("You are invited to join Client Desk");
  });
});

const noMail = {
  ...signedOut,
  signUpMode: () => json({ data: { open: true, admin: true, mail: false } }),
};
const NEW_PASSWORD = "a-long-password-1234";

async function join(api: Parameters<typeof stubApi>[0], path: string = PATH) {
  const stub = stubApi({ ...noMail, ...api });
  const app = await openApp(path);
  type(app.host.querySelector('input[name="name"]') as HTMLInputElement, "New Person");
  type(app.host.querySelector('input[name="password"]') as HTMLInputElement, NEW_PASSWORD);
  click(byText(app.host, "button", "Create account and join"));
  await settle();
  return { ...app, stub };
}

describe("joining where the server sends no mail", () => {
  it.each([
    ["workspace", PATH],
    ["organization", `/org-invite#${TOKEN}`],
  ])("a %s invitation makes the account, joins and signs in", async (kind, path) => {
    const { stub, router, host } = await join({}, path);
    const [, init] = callsTo(stub, "invite/join")[0] ?? [];
    expect(JSON.parse(String(init?.body))).toEqual({
      kind,
      token: TOKEN,
      name: "New Person",
      password: NEW_PASSWORD,
    });
    const [, signIn] = callsTo(stub, "sign-in/email")[0] ?? [];
    expect(JSON.parse(String(signIn?.body))).toEqual({ email: PEEKED.email, password: NEW_PASSWORD });
    expect(router.state.location.pathname).not.toMatch(/invite/);
    expect(host.querySelector('a[href="/sign-up"]')).toBeNull();
    expect(Object.values({ ...sessionStorage }).includes(TOKEN)).toBe(false);
  });

  it("a sign-in that fails after the join offers the sign-in page", async () => {
    const { host } = await join({ signIn: () => refusal("service_unavailable", 503) });
    expect(host.textContent).not.toContain("Create account and join");
    expect(byText<HTMLAnchorElement>(host, "a", "Sign in").getAttribute("href")).toBe("/sign-in");
  });

  it("an address that has an account is told to sign in, with the page to return to", async () => {
    const { host, stub } = await join({
      joinInvitation: () => refused("conflict", 409, { reason: "email_taken" }),
    });
    expect(host.textContent).toContain("This address already has an account");
    expect(callsTo(stub, "sign-in/email")).toHaveLength(0);
    expect(byText<HTMLAnchorElement>(host, "a", "Sign in").getAttribute("href")).toBe(
      "/sign-in?return-to=%2Finvite",
    );
  });

  it("a link that ended since it was read is read again and says how it ended", async () => {
    let state: unknown = PEEKED;
    const { host } = await join({
      peekInvitation: () => json({ data: state }),
      joinInvitation: () => {
        state = { state: "revoked" };
        return refused("link_unusable", 400);
      },
    });
    expect(host.textContent).toContain("This invitation was withdrawn");
  });

  it("an address on a company domain gets no form, only sign in", async () => {
    stubApi({ ...noMail, peekInvitation: () => json({ data: { ...PEEKED, company_domain: true } }) });
    const { host } = await openApp(PATH);
    expect(host.querySelector('input[name="password"]')).toBeNull();
    expect(byText(host, "a", "Sign in")).toBeTruthy();
  });
});

describe("what a refused join or sign-in says where the server sends no mail", () => {
  it("a password the server refuses says to choose another", async () => {
    const { host } = await join({
      joinInvitation: () => refused("validation_failed", 400, { reason: "password_breached" }),
    });
    expect(host.textContent).toContain("That password is not accepted");
    expect(host.textContent).toContain("Choose a longer or less common password.");
  });

  it("a sign-in refused as unconfirmed says to ask for a link, with no button named", async () => {
    const { host } = await join({ signIn: () => refusal("email_not_verified", 403) });
    expect(host.textContent).toContain("Your address is not confirmed yet. Ask for a link.");
  });
});

const INVITER = "Someone Else";
const ended = (reason: string, extra: Record<string, string> = {}) =>
  refused("invitation_unusable", 410, { reason, ...extra });
const blocked = (reason: string) => refused("forbidden", 403, { reason });
// name, the answer, the words it must show, and whether it tells the person to ask for a new invitation.
const STATES: [string, Response, string, boolean][] = [
  ["expired", ended("expired", { invited_by: INVITER }), "This invitation has expired", true],
  ["used", ended("used"), "This invitation was already used", true],
  ["revoked", ended("revoked"), "This invitation was withdrawn", true],
  ["an unknown link", refused("not_found", 404), "We cannot find this invitation", true],
  [
    "already a member",
    refused("conflict", 409, { reason: "already_member" }),
    "You are already a member",
    false,
  ],
  ["an unconfirmed email", blocked("email_unverified"), "Confirm your email first", false],
  ["another email", blocked("email_mismatch"), "This invitation is for a different email", false],
  ["too many attempts", refused("too_many_requests", 429), "Try again in a few minutes", false],
];

describe("the invitation page states", () => {
  it.each(STATES)("%s has its own words", async (_name, answer, words, asksForNew) => {
    stubApi({ acceptInvitation: () => answer.clone() });
    const { host } = await openApp(PATH);
    click(accept(host));
    await settle();
    expect(host.textContent).toContain(words);
    expect(host.textContent?.includes(ASK)).toBe(asksForNew);
    expect(host.textContent).not.toContain(INVITER);
    expect(host.textContent).not.toContain("words the user must never see");
  });

  it("another email offers sign out, then sign in again with the page to return to", async () => {
    const stub = stubApi({
      acceptInvitation: () => refused("forbidden", 403, { reason: "email_mismatch" }),
    });
    const { host, router } = await openApp(PATH);
    click(accept(host));
    await settle();
    click(byText(host, "button", "Sign out"));
    await settle();
    expect(callsTo(stub, "sign-out")).toHaveLength(1);
    expect(router.state.location.pathname).toBe("/sign-in");
    expect(new URLSearchParams(router.state.location.search).get("return-to")).toBe("/invite");
  });

  it("an ended session on the press sends the visitor to sign in with this page to return to", async () => {
    stubApi({ acceptInvitation: () => refusal("unauthenticated", 401) });
    const { host, router } = await openApp(PATH);
    click(accept(host));
    await settle();
    expect(router.state.location.pathname).toBe("/sign-in");
    expect(new URLSearchParams(router.state.location.search).get("return-to")).toBe("/invite");
  });

  it("a server failure keeps the button, and the next press asks again", async () => {
    const stub = stubApi({ acceptInvitation: () => refusal("service_unavailable", 503) });
    const { host } = await openApp(PATH);
    click(accept(host));
    await settle();
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    click(accept(host));
    await settle();
    expect(callsTo(stub, "invitations/accept")).toHaveLength(2);
  });
});
