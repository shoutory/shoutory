import { afterEach, describe, expect, it } from "vitest";
import {
  byText,
  click,
  closeApp,
  json,
  NEW_ORG,
  openApp,
  PEEKED,
  refusal,
  settle,
  stubApi,
} from "../../test/support/app";

afterEach(() => {
  closeApp();
  sessionStorage.clear();
});

const TOKEN = `orgtoken${"b".repeat(35)}`;
const PATH = `/org-invite#${TOKEN}`;
const refused = (code: string, status: number, details?: Record<string, string>) =>
  json({ error: { code, message: "words the user must never see", details, requestId: "req-42" } }, status);
const callsTo = (stub: ReturnType<typeof stubApi>) =>
  stub.mock.calls.filter(([path]) => path.includes("organization-invitations/accept"));
const accept = (host: ParentNode) => byText(host, "button", "Accept invitation");

describe("the organization invitation page (security floor)", () => {
  it("opens with no accept call, sends the token only in the body of one POST on press, and opens the organization", async () => {
    const stub = stubApi({ acceptOrgInvitation: () => json({ data: { organization_id: NEW_ORG } }) });
    const { host, router } = await openApp(PATH);
    expect(callsTo(stub)).toHaveLength(0);
    expect(document.title).not.toContain(TOKEN);
    expect([...host.querySelectorAll("a")].every((link) => !link.href.includes(TOKEN))).toBe(true);
    click(accept(host));
    await settle();
    const [path, init] = callsTo(stub)[0] ?? [];
    expect(callsTo(stub)).toHaveLength(1);
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ token: TOKEN });
    expect(path).not.toContain(TOKEN);
    expect(router.state.location.pathname).toBe(`/o/${NEW_ORG}`);
  });

  it("signed out it opens without a redirect and calls nothing", async () => {
    const stub = stubApi({ session: () => refusal("unauthenticated", 401) });
    const { host, router } = await openApp(PATH);
    expect(router.state.location).toMatchObject({ pathname: "/org-invite", hash: "" });
    expect(callsTo(stub)).toHaveLength(0);
    const signIn = byText<HTMLAnchorElement>(host, "a", "Sign in");
    expect(new URL(signIn.href, "http://x.invalid").searchParams.get("return-to")).toBe("/org-invite");
  });

  it("names the organization and its role before the person joins", async () => {
    const stub = stubApi({
      peekInvitation: () => json({ data: { ...PEEKED, name: "Harbour Group", role: "billing" } }),
    });
    const { host } = await openApp(PATH);
    expect(host.textContent).toContain("You are invited to join Harbour Group as Billing.");
    const read = stub.mock.calls.find(([path]) => path.includes("invite/peek"));
    expect(JSON.parse(String(read?.[1]?.body))).toEqual({ kind: "organization", token: TOKEN });
  });

  it.each(["short", "t".repeat(44)])("the malformed token %j calls nothing", async (bad) => {
    const stub = stubApi();
    const { host } = await openApp(`/org-invite#${bad}`);
    expect(host.textContent).toContain("We cannot find this invitation");
    expect(callsTo(stub)).toHaveLength(0);
  });
});

const ended = (reason: string) => refused("invitation_unusable", 410, { reason });
const blocked = (reason: string) => refused("forbidden", 403, { reason });
const STATES: [string, Response, string][] = [
  ["expired", ended("expired"), "This invitation has expired"],
  ["used", ended("used"), "This invitation was already used"],
  ["revoked", ended("revoked"), "This invitation was withdrawn"],
  ["an unknown link", refused("not_found", 404), "We cannot find this invitation"],
  [
    "already a member",
    refused("conflict", 409, { reason: "already_member" }),
    "You can already open this organization.",
  ],
  ["an unconfirmed email", blocked("email_unverified"), "Confirm your email first"],
  ["a different email", blocked("email_mismatch"), "This invitation is for a different email"],
];

describe("what the person is told when the server refuses", () => {
  it.each(STATES)("%s", async (_name, answer, words) => {
    const { host } = await (async () => {
      stubApi({ acceptOrgInvitation: () => answer.clone() });
      return openApp(PATH);
    })();
    click(accept(host));
    await settle();
    expect(host.textContent).toContain(words);
  });
});

describe("the page in Arabic", () => {
  it("reads in Arabic", async () => {
    stubApi();
    const { host } = await openApp(PATH, "ar");
    expect(host.querySelector("main h1")?.textContent).toMatch(/^[\s\p{Script=Arabic}\p{M}\d]+$/u);
  });
});
