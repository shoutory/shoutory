import { afterEach, describe, expect, it } from "vitest";
import {
  byText,
  callsTo,
  click,
  closeApp,
  confirmPassword,
  json,
  needsPassword,
  ORGS,
  openApp,
  openSwitcher,
  optionTexts,
  orgMembersFor,
  pageOf,
  refusal,
  rowOf,
  SHOWN_LINK,
  selectTrigger,
  settle,
  stubApi,
  switcherPage,
  type,
} from "../../test/support/app";

afterEach(closeApp);

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]') as HTMLElement;
const confirm = (label: string) => click(byText(document.body, '[role="dialog"] button', label));

async function openMembers(role: string, api = {}) {
  const organizations = pageOf(ORGS.map((org) => (org.id === "o1" ? { ...org, org_role: role } : org)));
  const stub = stubApi({ organizations, orgMembers: pageOf(orgMembersFor(role)), ...api });
  const opened = await openApp("/o/o1/members");
  return { stub, ...opened };
}
const buttons = (row: HTMLElement) => [...row.querySelectorAll("button")].map((b) => b.textContent?.trim());

describe("the organization members page states", () => {
  it("holds a busy status region while the people are read", async () => {
    const { host } = await openMembers("owner", { orgMembers: () => new Promise<Response>(() => undefined) });
    expect(host.querySelector('[role="status"][aria-busy="true"]')).not.toBeNull();
  });

  it("shows a failed read as an error with a retry, never as an empty list", async () => {
    const { host } = await openMembers("owner", { orgMembers: () => refusal("server_error", 500) });
    expect(host.querySelector('main [role="alert"]')).not.toBeNull();
    expect(byText(host, "button", "Retry")).toBeDefined();
  });

  it("says no invitation is pending, as the first use of the list", async () => {
    const { host } = await openMembers("owner", { orgInvitations: pageOf([]) });
    expect(host.textContent).toMatch(/no pending invitations/i);
  });

  it.each(["member", "billing"])("a %s sees the page unavailable and no list call", async (role) => {
    const { stub, host } = await openMembers(role);
    // The page is open to an owner or admin of the organization, which is what the sentence says.
    expect(host.textContent).toMatch(/only an owner or admin of this organization can see its members/i);
    expect(callsTo(stub, "GET", "/organizations/o1/members")).toHaveLength(0);
  });

  it("lists members with their organization role and invitations with their expiry", async () => {
    const { host } = await openMembers("owner");
    expect(rowOf(host, "Member Three").textContent).toContain("Member");
    expect(rowOf(host, "Billing Four").textContent).toContain("Billing");
    expect(rowOf(host, "pending-org@example.test").textContent).toContain("Member");
    expect(rowOf(host, "old-org@example.test").textContent).toContain("Expired");
    // The column of a date is held open, so the date takes two lines at most.
    const when = rowOf(host, "pending-org@example.test").querySelector("time")?.closest("td");
    expect(when?.classList).toContain("min-w-52");
  });

  it("is in the switcher for owners and admins only", async () => {
    await openMembers("owner");
    await openSwitcher();
    expect(switcherPage("org-members")).not.toBeNull();
    closeApp();
    await openMembers("member");
    await openSwitcher();
    expect(switcherPage("clients")).not.toBeNull();
    expect(switcherPage("org-members")).toBeNull();
  });
});

describe("who can be removed", () => {
  it.each([
    ["owner", "Person Sample", []],
    ["owner", "Admin Two", ["Remove Admin Two"]],
    ["owner", "Member Three", ["Remove Member Three"]],
    ["admin", "Owner Zero", []],
    ["admin", "Person Sample", []],
    ["admin", "Member Three", ["Remove Member Three"]],
  ])("as %s the row of %s has the buttons %j", async (caller, name, expected) => {
    const { host } = await openMembers(caller);
    expect(buttons(rowOf(host, name)).map((label) => label?.replace(/\s+/g, " "))).toEqual(expected);
  });

  it("explains that the only owner stays, on the row, not by hiding it", async () => {
    const { host } = await openMembers("admin");
    expect(rowOf(host, "Owner Zero").textContent).toMatch(/needs one owner/i);
  });
});

describe("removing a member", () => {
  const start = async (api = {}) => {
    const opened = await openMembers("owner", api);
    click(byText(rowOf(opened.host, "Admin Two"), "button", "Remove"));
    await settle();
    return opened;
  };

  it("says what ends before anything is sent", async () => {
    const { stub } = await start();
    expect(dialog().textContent).toMatch(/every workspace.*signed out/i);
    expect(callsTo(stub, "DELETE", "/members/u2")).toHaveLength(0);
  });

  it("asks the password, removes, closes after the answer and reads the list again", async () => {
    const { stub } = await start(needsPassword("removeOrgMember", () => json({ data: null })));
    confirm("Remove");
    await settle();
    await confirmPassword();
    await settle();
    expect(callsTo(stub, "DELETE", "/organizations/o1/members/u2")).toHaveLength(2);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(callsTo(stub, "GET", "/organizations/o1/members")).toHaveLength(2);
  });

  it("keeps the dialog open and busy while the call runs, and a second press sends one DELETE", async () => {
    const { stub } = await start({ removeOrgMember: () => new Promise<Response>(() => undefined) });
    confirm("Remove");
    await settle();
    confirm("Remove");
    await settle();
    expect(callsTo(stub, "DELETE", "/members/u2")).toHaveLength(1);
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it.each([
    ["the last owner", refusal("conflict", 409, { reason: "last_owner" }), /needs one owner/i],
    ["a refusal of the caller's rank", refusal("forbidden", 403), /cannot make that change/i],
  ])("%s has its own words and changes nothing", async (_name, answer, words) => {
    const { stub } = await start({ removeOrgMember: () => answer.clone() });
    confirm("Remove");
    await settle();
    expect(dialog().textContent).toMatch(words);
    expect(callsTo(stub, "GET", "/organizations/o1/members")).toHaveLength(1);
  });
});

describe("inviting to the organization", () => {
  const email = () => dialog().querySelector<HTMLInputElement>('input[name="email"]') as HTMLInputElement;
  const open = async (api = {}) => {
    const opened = await openMembers("owner", api);
    click(byText(opened.host, "button", "Invite"));
    await settle();
    return opened;
  };

  it("offers Admin, Member and Billing, never Owner", async () => {
    await open();
    click(selectTrigger(dialog(), "Role"));
    expect(optionTexts()).toEqual(["Admin", "Member", "Billing"]);
  });

  it.each(["", "not an email"])("refuses the address %j before any call", async (address) => {
    const { stub } = await open();
    type(email(), address);
    confirm("Send invitation");
    await settle();
    expect(callsTo(stub, "POST", "/invitations")).toHaveLength(0);
    expect(dialog().textContent).toMatch(/valid email/i);
  });

  it("asks the password, sends the address and role, closes and reads the invitations again", async () => {
    const created = { id: "oi3", email: "new@example.test", org_role: "member" };
    const { stub } = await open(needsPassword("inviteToOrg", () => json({ data: created }, 201)));
    type(email(), "new@example.test");
    confirm("Send invitation");
    await settle();
    await confirmPassword();
    await settle();
    const sent = callsTo(stub, "POST", "/organizations/o1/invitations").map(([, init]) =>
      JSON.parse(String(init?.body)),
    );
    expect(sent).toEqual([
      { email: "new@example.test", org_role: "member", send_mail: true },
      { email: "new@example.test", org_role: "member", send_mail: true },
    ]);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(callsTo(stub, "GET", "/organizations/o1/invitations")).toHaveLength(2);
  });

  it("names a duplicate pending invitation", async () => {
    await open({ inviteToOrg: () => refusal("conflict", 409, { reason: "pending_duplicate" }) });
    type(email(), "pending-org@example.test");
    confirm("Send invitation");
    await settle();
    expect(dialog().textContent).toMatch(/already invited/i);
  });
});

describe("an organization invitation that shows its link", () => {
  const shownLink = () => dialog().querySelector<HTMLInputElement>("input[readonly]")?.value;

  it("is the only way with no mail, and stays on screen until Done", async () => {
    const created = { id: "oi3", email: "new@example.test", org_role: "member", link: SHOWN_LINK };
    const { host, stub } = await openMembers("owner", {
      signUpMode: () => json({ data: { open: false, admin: true, mail: false } }),
      inviteToOrg: () => json({ data: created }, 201),
    });
    click(byText(host, "button", "Invite"));
    await settle();
    type(dialog().querySelector<HTMLInputElement>('input[name="email"]') as HTMLInputElement, created.email);
    confirm("Create invitation link");
    await settle();
    const [call] = callsTo(stub, "POST", "/organizations/o1/invitations");
    expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({ send_mail: false });
    expect(shownLink()).toBe(SHOWN_LINK);
    const anchor = dialog().querySelector('a[href^="https://wa.me/"]') as HTMLAnchorElement;
    expect(new URL(anchor.href).searchParams.get("text")).toBe(
      `You are invited to Acme Agency. Join here:\n${SHOWN_LINK}`,
    );
    confirm("Done");
    await settle();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("asks the password for a new link, then shows it", async () => {
    const answer = () => json({ data: { id: "oi4", link: SHOWN_LINK } }, 201);
    const { host, stub } = await openMembers("owner", needsPassword("newOrgInvitationLink", answer));
    click(byText(rowOf(host, "old-org@example.test"), "button", "New link"));
    await settle();
    confirm("New link");
    await settle();
    await confirmPassword();
    await settle();
    expect(callsTo(stub, "POST", "/invitations/oi2/link")).toHaveLength(2);
    expect(document.body.querySelector<HTMLInputElement>("input[readonly]")?.value).toBe(SHOWN_LINK);
  });
});

describe("an organization invitation that ended elsewhere", () => {
  const ended = () => refusal("conflict", 409, { reason: "invitation_already_ended" });

  it.each([
    ["New link", { newOrgInvitationLink: ended }],
    ["Revoke", { revokeOrgInvitation: ended }],
  ])("%s says so and reads the list again", async (label, api) => {
    const { host, stub } = await openMembers("owner", api);
    click(byText(rowOf(host, "old-org@example.test"), "button", label));
    await settle();
    confirm(label);
    await settle();
    expect(dialog().querySelector('[role="alert"]')?.textContent).toMatch(/no longer pending/i);
    expect(callsTo(stub, "GET", "/organizations/o1/invitations")).toHaveLength(2);
  });

  it("an expired one is marked so, and can still get a new link", async () => {
    const { host } = await openMembers("owner");
    const row = rowOf(host, "old-org@example.test");
    expect(row.textContent).toContain("Expired");
    expect(buttons(row)).toHaveLength(2);
  });
});

describe("revoking an invitation", () => {
  it("asks first, then revokes and reads the list again", async () => {
    const { stub, host } = await openMembers("owner");
    click(byText(rowOf(host, "pending-org@example.test"), "button", "Revoke"));
    await settle();
    expect(callsTo(stub, "DELETE", "/invitations/oi1")).toHaveLength(0);
    confirm("Revoke");
    await settle();
    expect(callsTo(stub, "DELETE", "/organizations/o1/invitations/oi1")).toHaveLength(1);
    expect(callsTo(stub, "GET", "/organizations/o1/invitations")).toHaveLength(2);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
});

describe("the page in Arabic", () => {
  it("has Arabic words in the heading and the invite dialog", async () => {
    stubApi({ orgMembers: pageOf(orgMembersFor("owner")) });
    const { host } = await openApp("/o/o1/members", "ar");
    const arabic = /^[\s\p{Script=Arabic}\p{M}\d]+$/u;
    expect(host.querySelector("main h1")?.textContent).toMatch(arabic);
    click(host.querySelector('[data-testid="org-invite-open"]') as HTMLElement);
    await settle();
    expect(dialog().querySelector("h2")?.textContent).toMatch(arabic);
  });
});
