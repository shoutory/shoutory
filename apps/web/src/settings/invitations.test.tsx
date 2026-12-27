import { afterEach, describe, expect, it } from "vitest";
import {
  builtInRoles,
  byText,
  callsTo,
  click,
  closeApp,
  INVITATIONS,
  json,
  openMembers,
  optionTexts,
  pageOf,
  pick,
  press,
  refusal,
  rowOf,
  SHOWN_LINK,
  selectTrigger,
  settle,
  type,
} from "../../test/support/app";

afterEach(closeApp);

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]') as HTMLElement;
const confirm = (label: string) => click(byText(document.body, '[role="dialog"] button', label));
const email = () => dialog().querySelector<HTMLInputElement>('input[name="email"]') as HTMLInputElement;

async function invite(caller: string, api = {}, address = "new@example.test") {
  const opened = await openMembers(caller, api);
  click(byText(opened.host, "button", "Invite"));
  await settle();
  type(email(), address);
  confirm("Send invitation");
  await settle();
  return opened;
}

describe("the Invite control while the members list loads", () => {
  it("is rendered and enabled above the list, so it does not move when the list arrives", async () => {
    const { host } = await openMembers("admin", { members: () => new Promise<Response>(() => undefined) });
    const button = byText(host, "button", "Invite");
    const loading = host.querySelector('[role="status"][aria-busy="true"]') as HTMLElement;
    expect(button.hasAttribute("disabled")).toBe(false);
    expect(button.compareDocumentPosition(loading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe("inviting a person", () => {
  it.each([
    ["the default role and 48 hours", {}, { role_key: "viewer", expires_in: 172_800 }],
    [
      "a chosen role and expiry",
      { Role: "Editor", "Expires after": "7 days" },
      { role_key: "editor", expires_in: 604_800 },
    ],
  ])(
    "sends the address and %s, closes only after the answer, then reads the list again",
    async (_name, picks, sent) => {
      const { host, stub } = await openMembers("admin");
      click(byText(host, "button", "Invite"));
      await settle();
      type(email(), "new@example.test");
      for (const [label, option] of Object.entries(picks)) pick(dialog(), label, option);
      confirm("Send invitation");
      await settle();
      const [call] = callsTo(stub, "POST", "/invitations");
      expect(JSON.parse(String(call?.[1]?.body))).toEqual({
        email: "new@example.test",
        send_mail: true,
        ...sent,
      });
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(callsTo(stub, "GET", "/invitations")).toHaveLength(2);
    },
  );

  it("keeps the dialog open while the call runs, and a second press sends one POST", async () => {
    const { stub } = await invite("admin", { invite: () => new Promise<Response>(() => undefined) });
    confirm("Send invitation");
    await settle();
    expect(callsTo(stub, "POST", "/invitations")).toHaveLength(1);
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it("the expiry list has the five presets", async () => {
    const { host } = await openMembers("admin");
    click(byText(host, "button", "Invite"));
    await settle();
    click(selectTrigger(dialog(), "Expires after"));
    expect(optionTexts()).toEqual(["1 hour", "24 hours", "48 hours", "7 days", "14 days"]);
  });

  it.each(["", "not an email", "x@"])("the address %j is refused before any call", async (address) => {
    const { stub } = await invite("admin", {}, address);
    expect(callsTo(stub, "POST", "/invitations")).toHaveLength(0);
    expect(dialog().textContent).toMatch(/valid email/i);
  });
});

describe("the role of an invitation waits for the roles", () => {
  const sendButton = () => byText(dialog(), "button", "Send invitation");
  const open = async (roles: () => Promise<Response> | Response) => {
    const opened = await openMembers("admin", { roles });
    click(byText(opened.host, "button", "Invite"));
    await settle();
    type(email(), "new@example.test");
    return opened;
  };

  it("shows that the roles are loading, keeps Send unavailable and posts nothing", async () => {
    const { stub } = await open(() => new Promise<Response>(() => undefined));
    expect(dialog().textContent).toMatch(/loading roles/i);
    expect(sendButton().getAttribute("aria-disabled")).toBe("true");
    click(sendButton());
    await settle();
    expect(callsTo(stub, "POST", "/invitations")).toHaveLength(0);
  });

  it("shows a failed read with Retry, keeps Send unavailable, and offers the roles after Retry", async () => {
    let fail = true;
    const { stub } = await open(() =>
      fail ? refusal("service_unavailable", 503) : json({ data: builtInRoles() }),
    );
    expect(dialog().querySelector('[role="alert"]')).not.toBeNull();
    expect(sendButton().getAttribute("aria-disabled")).toBe("true");
    const before = callsTo(stub, "GET", "/roles").length;
    fail = false;
    click(byText(dialog(), "button", "Retry"));
    await settle();
    expect(callsTo(stub, "GET", "/roles")).toHaveLength(before + 1);
    expect(dialog().querySelector('[role="alert"]')).toBeNull();
    expect(sendButton().getAttribute("aria-disabled")).not.toBe("true");
  });

  it("posts the role the person sees chosen once the roles are in, Viewer by default", async () => {
    const { stub } = await open(() => json({ data: builtInRoles() }));
    expect(dialog().textContent).not.toMatch(/loading roles/i);
    expect(sendButton().getAttribute("aria-disabled")).not.toBe("true");
    click(sendButton());
    await settle();
    const [call] = callsTo(stub, "POST", "/invitations");
    expect(JSON.parse(String(call?.[1]?.body)).role_key).toBe("viewer");
  });
});

describe("refusals to an invitation", () => {
  it.each([
    ["already invited", refusal("conflict", 409, { reason: "pending_duplicate" }), /already invited/i],
    ["at the limit of 100", refusal("limit_reached", 409), /100 pending/i],
    ["throttled", refusal("too_many_requests", 429), /too many/i],
  ])("a refusal %s has its own words and keeps the typed address", async (_name, answer, words) => {
    await invite("admin", { invite: () => answer.clone() });
    expect(dialog().querySelector('[role="alert"]')?.textContent).toMatch(words);
    expect(email().value).toBe("new@example.test");
  });

  it("a refused rank reads the lists again; an ended session goes to sign in", async () => {
    const rank = await invite("admin", { invite: () => refusal("forbidden", 403) });
    expect(callsTo(rank.stub, "GET", "/api/v1/workspaces?").length).toBeGreaterThan(1);
    closeApp();
    const ended = await invite("admin", { invite: () => refusal("unauthenticated", 401) });
    expect(ended.router.state.location.pathname).toBe("/sign-in");
  });
});

const noMail = { signUpMode: () => json({ data: { open: false, admin: true, mail: false } }) };
const made = () =>
  json({ data: { id: "i3", email: "new@example.test", role_key: "viewer", link: SHOWN_LINK } }, 201);
const shownLink = () => dialog().querySelector<HTMLInputElement>("input[readonly]")?.value;
const sentBodies = (stub: Awaited<ReturnType<typeof openMembers>>["stub"]) =>
  callsTo(stub, "POST", "/invitations").map(([, init]) => JSON.parse(String(init?.body)));
const open = async (api = {}) => {
  const opened = await openMembers("admin", { invite: made, ...api });
  click(byText(opened.host, "button", "Invite"));
  await settle();
  type(email(), "new@example.test");
  return opened;
};
const switchOff = () =>
  click(byText(dialog(), "label", "Send the invitation by mail").querySelector("input") as HTMLElement);

describe("an invitation that shows its link", () => {
  it("is asked for with the switch off, and stays on screen until Done", async () => {
    const { stub } = await open();
    switchOff();
    confirm("Create invitation link");
    await settle();
    expect(sentBodies(stub)).toMatchObject([{ send_mail: false }]);
    expect(dialog().textContent).toContain("They confirm new@example.test by mail before they join.");
    expect(shownLink()).toBe(SHOWN_LINK);
    press(dialog(), "Escape");
    await settle();
    expect(shownLink()).toBe(SHOWN_LINK);
    expect(callsTo(stub, "GET", "/invitations")).toHaveLength(2);
    confirm("Done");
    await settle();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.body.textContent).not.toContain(SHOWN_LINK);
  });

  it("is the only way with no mail: no switch, and the link says who can use it", async () => {
    const { stub } = await open(noMail);
    expect(dialog().textContent).not.toContain("Send the invitation by mail");
    expect(dialog().textContent).toContain("This server sends no mail.");
    expect(dialog().querySelector('a[href$="README.md#mail"]')?.textContent).toContain("set up mail");
    confirm("Create invitation link");
    await settle();
    expect(sentBodies(stub)).toMatchObject([{ send_mail: false }]);
    expect(dialog().textContent).toContain("Anyone with this link can join as new@example.test.");
  });
});

describe("an invitation on a server whose mail is off or unread", () => {
  it("turns to the link, not to a refusal, when the mode was unread and no mail is set up", async () => {
    let calls = 0;
    const { stub } = await open({
      signUpMode: () => refusal("service_unavailable", 503),
      invite: () => (++calls === 1 ? refusal("conflict", 409, { reason: "mail_not_set_up" }) : made()),
    });
    confirm("Send invitation");
    await settle();
    expect(dialog().querySelector('[role="alert"]')).toBeNull();
    expect(dialog().textContent).not.toContain("Send the invitation by mail");
    confirm("Create invitation link");
    await settle();
    expect(sentBodies(stub).map((body) => body.send_mail)).toEqual([true, false]);
    expect(dialog().textContent).toContain("Anyone with this link can join as new@example.test.");
  });

  it("sends it with a sentence that names the workspace", async () => {
    await open(noMail);
    confirm("Create invitation link");
    await settle();
    const anchor = dialog().querySelector('a[href^="https://wa.me/"]') as HTMLAnchorElement;
    expect(new URL(anchor.href).searchParams.get("text")).toBe(
      `You are invited to Acme One. Join here:\n${SHOWN_LINK}`,
    );
  });
});

describe("a new link for a pending invitation", () => {
  const ask = async (api = {}) => {
    const opened = await openMembers("admin", api);
    click(byText(rowOf(opened.host, "old@example.test"), "button", "New link"));
    await settle();
    return opened;
  };

  it("says the old one stops, sends nothing until confirmed, then shows the new one once", async () => {
    const { stub } = await ask();
    expect(dialog().textContent).toContain("The link they have now stops working.");
    expect(callsTo(stub, "POST", "/link")).toHaveLength(0);
    confirm("New link");
    await settle();
    expect(callsTo(stub, "POST", "/invitations/i2/link")).toHaveLength(1);
    expect(shownLink()).toBe(SHOWN_LINK);
    expect(dialog().textContent).toContain("old@example.test");
    press(dialog(), "Escape");
    await settle();
    expect(shownLink()).toBe(SHOWN_LINK);
    expect(callsTo(stub, "GET", "/invitations")).toHaveLength(2);
    confirm("Done");
    await settle();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("of one that already ended says so and the list is read again", async () => {
    const { stub } = await ask({
      newInvitationLink: () => refusal("conflict", 409, { reason: "invitation_already_ended" }),
    });
    confirm("New link");
    await settle();
    expect(dialog().querySelector('[role="alert"]')?.textContent).toMatch(/no longer pending/i);
    expect(callsTo(stub, "GET", "/invitations").length).toBeGreaterThan(1);
  });
});

describe("revoking a pending invitation", () => {
  const revoke = async (api = {}, address = "pending@example.test") => {
    const opened = await openMembers("admin", api);
    click(byText(rowOf(opened.host, address), "button", "Revoke"));
    await settle();
    return opened;
  };

  it("names the invitee and sends nothing until confirmed, then reads the list again and keeps the table", async () => {
    let reads = 0;
    const list = pageOf(INVITATIONS);
    const { stub, host } = await revoke({
      invitations: () => (++reads === 1 ? list() : new Promise<Response>(() => undefined)),
    });
    expect(dialog().textContent).toContain("pending@example.test");
    expect(callsTo(stub, "DELETE", "/invitations/i1")).toHaveLength(0);
    confirm("Revoke");
    await settle();
    expect(callsTo(stub, "DELETE", "/invitations/i1")).toHaveLength(1);
    expect(callsTo(stub, "GET", "/invitations")).toHaveLength(2);
    expect(rowOf(host, "old@example.test")).toBeDefined();
    expect(document.activeElement).toBe(host.querySelector("h2"));
  });

  it("an invitation that already ended says so and the list is read again", async () => {
    const { stub } = await revoke({
      revokeInvitation: () => refusal("conflict", 409, { reason: "invitation_already_ended" }),
    });
    confirm("Revoke");
    await settle();
    expect(dialog().querySelector('[role="alert"]')?.textContent).toMatch(/no longer pending/i);
    expect(callsTo(stub, "GET", "/invitations").length).toBeGreaterThan(1);
  });

  it("an expired invitation is marked expired and can still be revoked", async () => {
    const { host } = await openMembers("admin");
    const row = rowOf(host, "old@example.test");
    expect(row.textContent).toMatch(/expired/i);
    expect(byText(row, "button", "Revoke")).toBeDefined();
  });
});
