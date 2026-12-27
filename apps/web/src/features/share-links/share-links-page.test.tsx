import { afterEach, describe, expect, it } from "vitest";
import {
  byText,
  callsTo,
  click,
  closeApp,
  HANDED_URL,
  json,
  openApp,
  PORTAL_CONTACTS,
  PORTAL_GRANTS,
  pageOf,
  pick,
  refusal,
  roleOf,
  selectTrigger,
  settle,
  stubApi,
  type,
  WORKSPACES,
} from "../../../test/support/app";

afterEach(closeApp);

const PATH = "/w/w1/settings/share-links";
const READ_FAILED = { error: { code: "internal_error", requestId: "r" } };
const BASE = "/api/v1/workspaces/w1/portal";
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]') as HTMLElement;
const grantRows = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>('[data-testid="grant-row"]')];
const grantWith = (host: HTMLElement, text: string) =>
  grantRows(host).find((row) => row.textContent?.includes(text)) as HTMLElement;

describe("the share links manager", () => {
  it("shows each link as opened, not opened or revoked, and never a token or a link", async () => {
    stubApi({ workspaces: roleOf("admin") });
    const { host } = await openApp(PATH);
    expect(grantRows(host)).toHaveLength(3);
    expect(grantWith(host, "Opened").textContent).toContain("client@example.test");
    expect(grantWith(host, "Not opened")).toBeTruthy();
    expect(grantWith(host, "Revoked")).toBeTruthy();
    expect(host.innerHTML.toLowerCase()).not.toContain("token");
  });
});

// The page's two halves are read and offered by two different permissions.
describe("the share links manager: what each permission opens", () => {
  const holding = (...permissions: string[]) =>
    pageOf(WORKSPACES.map((one) => (one.id === "w1" ? { ...one, role_name: "Custom", permissions } : one)));
  const LINKS = "/api/v1/workspaces/w1/share-links";

  it.each([
    ["portal.manage", true, false],
    ["share.manage", false, true],
    ["settings.manage", false, false],
  ])("shows and reads only its own blocks with %s", async (permission, portal, shared) => {
    const stub = stubApi({ workspaces: holding(permission) });
    const { host } = await openApp(PATH);
    await settle();
    const text = host.textContent ?? "";
    expect({
      contacts: text.includes("Add contact"),
      reviewLinks: text.includes("Review links"),
      clientLinks: text.includes("Shared links"),
      menu: document.querySelector(`nav a[href="${PATH}"]`) !== null,
      portalRead: callsTo(stub, "GET", BASE).length > 0,
      linksRead: callsTo(stub, "GET", LINKS).length > 0,
      busy: host.querySelector('[aria-busy="true"]') !== null,
    }).toEqual({
      contacts: portal,
      reviewLinks: portal,
      clientLinks: shared,
      menu: portal || shared,
      portalRead: portal,
      linksRead: shared,
      busy: false,
    });
  });
});

describe("the share links manager while it loads", () => {
  it("keeps the title and holds the three lists back until every one has answered", async () => {
    stubApi({
      workspaces: roleOf("admin"),
      shareLinks: () => new Promise<Response>(() => undefined) as unknown as Response,
    });
    const { host } = await openApp(PATH);
    await settle();
    expect(host.querySelector("h1")?.textContent).toBe("Share links");
    expect([grantRows(host), host.textContent?.includes("Review links")]).toEqual([[], false]);
  });

  it("holds the lists back until the platform names have answered too", async () => {
    stubApi({
      workspaces: roleOf("admin"),
      providers: () => new Promise<Response>(() => undefined) as unknown as Response,
    });
    const { host } = await openApp(PATH);
    await settle();
    expect([grantRows(host), host.querySelector('[aria-busy="true"]') !== null]).toEqual([[], true]);
  });

  it.each([
    ["the contacts", { portalContacts: () => json(READ_FAILED, 500) }, true],
    ["the sent links", { portalGrants: () => json(READ_FAILED, 500) }, true],
    ["the client links", { shareLinks: () => json(READ_FAILED, 500) }, true],
    ["the platform names", { providers: () => json(READ_FAILED, 500) }, false],
  ])("shows the page, never a lasting placeholder, when %s cannot be read", async (_name, api, error) => {
    stubApi({ workspaces: roleOf("admin"), ...api });
    const { host } = await openApp(PATH);
    await settle();
    expect([
      host.querySelector('[aria-busy="true"]'),
      host.querySelector('[role="alert"]') !== null,
      host.textContent?.includes("Review links"),
    ]).toEqual([null, error, true]);
  });
});

describe("the share links manager: names and languages", () => {
  it("isolates a contact's name from the row around it", async () => {
    stubApi({ workspaces: roleOf("admin") });
    const { host } = await openApp(PATH);
    const name = [...host.querySelectorAll("bdi")].find((one) => one.textContent === "Client One");
    expect(name).toBeDefined();
  });

  it("marks each language of the review pages with its own language, in the list and once chosen", async () => {
    stubApi({ workspaces: roleOf("admin") });
    const { host } = await openApp(PATH);
    click(byText(host, "button", "Add contact"));
    await settle();
    click(selectTrigger(dialog(), "Language of the review pages"));
    const langOf = (word: string) =>
      [...document.body.querySelectorAll('[role="option"]')]
        .find((one) => one.textContent === word)
        ?.closest("[lang]")
        ?.getAttribute("lang") ??
      [...document.body.querySelectorAll('[role="option"] [lang]')]
        .find((one) => one.textContent === word)
        ?.getAttribute("lang");
    expect(langOf("English")).toBe("en");
    expect(langOf("العربية")).toBe("ar");
  });

  it("shows the chosen language in the select with its own language", async () => {
    stubApi({ workspaces: roleOf("admin") });
    const { host } = await openApp(PATH);
    click(byText(host, "button", "Add contact"));
    await settle();
    pick(dialog(), "Language of the review pages", "العربية");
    await settle();
    const shown = selectTrigger(dialog(), "Language of the review pages").querySelector("[lang]");
    expect([shown?.textContent, shown?.getAttribute("lang")]).toEqual(["العربية", "ar"]);
  });

  it("offers resend and revoke only for a link that is still live", async () => {
    stubApi({ workspaces: roleOf("admin") });
    const { host } = await openApp(PATH);
    expect(grantWith(host, "Not opened").textContent).toContain("Resend");
    expect(grantWith(host, "Not opened").textContent).toContain("Revoke");
    expect(grantWith(host, "Revoked").textContent).not.toContain("Resend");
    expect(grantWith(host, "Revoked").textContent).not.toContain("Revoke ");
  });

  it("offers resend only for a grant of the review scope, where the server accepts it", async () => {
    const other = { ...PORTAL_GRANTS[1], id: "g-items", scope: "items", contact_email: "items@example.test" };
    stubApi({ workspaces: roleOf("admin"), portalGrants: pageOf([other]) });
    const { host } = await openApp(PATH);
    expect(grantWith(host, "items@example.test").textContent).toContain("Revoke");
    expect(grantWith(host, "items@example.test").textContent).not.toContain("Resend");
  });
});

describe("the share links manager: turning a contact off and on", () => {
  const press = async (id: string, scope: ParentNode = document) => {
    click(scope.querySelector(`[data-testid="${id}"]`) as HTMLElement);
    await settle();
  };

  it.each([
    ["active", "contact-disable", "disable", /share links stay open/i],
    ["disabled", "contact-enable", "enable", /no earlier link comes back/i],
  ])("asks before changing an %s contact, and says what stays", async (status, button, action, words) => {
    const contacts = PORTAL_CONTACTS.map((one) => ({ ...one, status }));
    const stub = stubApi({ workspaces: roleOf("admin"), portalContacts: pageOf(contacts) });
    await openApp(PATH);
    await press(button);
    expect(dialog().textContent).toMatch(words);
    await press("contact-confirm", dialog());
    const path = `${BASE}/contacts/${PORTAL_CONTACTS[0]?.id}/${action}`;
    expect(callsTo(stub, "POST", path)).toHaveLength(1);
  });
});

describe("the share links manager: the approval steps a contact holds alone", () => {
  it.each([
    ["names the steps and what happens to posts", [1, 3], /steps? 1 and 3.*will be refused/i],
    ["says nothing where there is none", [], null],
  ])("the disable dialog %s", async (_name, needed, words) => {
    const contacts = PORTAL_CONTACTS.map((one) => ({ ...one, needed_in_steps: needed }));
    stubApi({ workspaces: roleOf("admin"), portalContacts: pageOf(contacts) });
    await openApp(PATH);
    click(document.querySelector('[data-testid="contact-disable"]') as HTMLElement);
    await settle();
    if (words) expect(dialog().textContent).toMatch(words);
    else expect(dialog().textContent).not.toMatch(/will be refused/i);
  });
});

describe("the share links manager: adding a contact", () => {
  it("preselects the workspace's default language for a new contact's review pages", async () => {
    const stub = stubApi({
      workspaces: roleOf("admin"),
      workspaceProfile: () => json({ data: { portal_default_locale: "ar" } }),
    });
    const { host } = await openApp(PATH);
    click(byText(host, "button", "Add contact"));
    await settle();
    type(dialog().querySelector('input[name="email"]') as HTMLInputElement, "new@example.test");
    click(byText(dialog(), "button", "Add contact"));
    await settle();
    const [call] = callsTo(stub, "POST", `${BASE}/contacts`);
    expect(JSON.parse(String(call?.[1]?.body)).locale).toBe("ar");
  });

  it("adds a contact with the address, name and page language, then reads the lists again", async () => {
    const stub = stubApi({ workspaces: roleOf("admin") });
    const { host } = await openApp(PATH);
    click(byText(host, "button", "Add contact"));
    await settle();
    type(dialog().querySelector('input[name="email"]') as HTMLInputElement, "new@example.test");
    type(dialog().querySelector('input[name="display_name"]') as HTMLInputElement, "New Client");
    click(byText(dialog(), "button", "Add contact"));
    await settle();
    const [call] = callsTo(stub, "POST", `${BASE}/contacts`);
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({
      email: "new@example.test",
      display_name: "New Client",
      locale: "en",
    });
    expect(callsTo(stub, "GET", `${BASE}/contacts`).length).toBeGreaterThan(1);
  });
});

describe("the share links manager: a long list", () => {
  it("reads one page of links, newest first as the server sends them, and a load more control reads the next", async () => {
    const newer = { ...PORTAL_GRANTS[1], id: "g-newer", contact_email: "newer@example.test" };
    const older = { ...PORTAL_GRANTS[1], id: "g-older", contact_email: "older@example.test" };
    let reads = 0;
    const stub = stubApi({
      workspaces: roleOf("admin"),
      portalGrants: () => {
        reads += 1;
        return reads === 1
          ? json({ data: [newer], meta: { next_cursor: "cursor-1" } })
          : json({ data: [older], meta: { next_cursor: null } });
      },
    });
    const { host } = await openApp(PATH);
    expect(callsTo(stub, "GET", `${BASE}/grants`)).toHaveLength(1);
    expect(grantRows(host)).toHaveLength(1);
    click(byText(host, "button", "Load more"));
    await settle();
    expect(callsTo(stub, "GET", `${BASE}/grants`)[1]?.[0]).toContain("cursor=cursor-1");
    expect(grantRows(host).map((row) => (row.textContent?.includes("newer@") ? "newer" : "older"))).toEqual([
      "newer",
      "older",
    ]);
    expect(() => byText(host, "button", "Load more")).toThrow();
  });
});

describe("the share links manager: links and access", () => {
  it("sends a link to a contact, and resends a live one", async () => {
    const stub = stubApi({ workspaces: roleOf("admin") });
    const { host } = await openApp(PATH);
    click(byText(host, "button", "Send a link"));
    await settle();
    const [issued] = callsTo(stub, "POST", `${BASE}/grants`);
    expect(JSON.parse(String(issued?.[1]?.body))).toEqual({
      contact_id: PORTAL_CONTACTS[0]?.id,
      scope: "workspace_review_scope",
    });
    click(byText(grantWith(host, "Not opened"), "button", "Resend"));
    await settle();
    expect(callsTo(stub, "POST", "/grants/g-unused/resend")).toHaveLength(1);
  });

  it("sends the key of a send again on its retry, and a new key once it has gone through", async () => {
    let answers = 0;
    const stub = stubApi({
      workspaces: roleOf("admin"),
      issueGrant: () =>
        ++answers === 1 ? refusal("internal_error", 500) : json({ data: { id: "g-new" } }, 201),
    });
    const { host } = await openApp(PATH);
    for (let press = 0; press < 3; press++) {
      click(byText(host, "button", "Send a link"));
      await settle();
    }
    const keys = callsTo(stub, "POST", `${BASE}/grants`).map(([, init]) =>
      new Headers(init?.headers).get("idempotency-key"),
    );
    expect(keys).toHaveLength(3);
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect([keys[1] === keys[0], keys[2] === keys[0]]).toEqual([true, false]);
  });

  it("revokes only after the question is answered yes", async () => {
    const stub = stubApi({ workspaces: roleOf("admin") });
    const { host } = await openApp(PATH);
    click(byText(grantWith(host, "Not opened"), "button", "Revoke"));
    await settle();
    expect(callsTo(stub, "POST", "/revoke")).toHaveLength(0);
    click(byText(dialog(), "button", "Revoke"));
    await settle();
    expect(callsTo(stub, "POST", "/grants/g-unused/revoke")).toHaveLength(1);
  });

  it.each([
    ["an Editor", "editor"],
    ["a Viewer", "viewer"],
  ])("is not offered to %s", async (_name, role) => {
    const stub = stubApi({ workspaces: roleOf(role), portalContacts: pageOf([]) });
    const { host } = await openApp(PATH);
    expect(callsTo(stub, "GET", BASE)).toHaveLength(0);
    expect(host.textContent).not.toContain("Add contact");
  });
});

const on = () => json({ data: { enabled: true } });
const noMail = () => json({ data: { open: true, admin: true, mail: false } });
const toggle = (host: HTMLElement) => host.querySelector<HTMLInputElement>('input[role="switch"]');
const LINK_FIELD = () => dialog()?.querySelector<HTMLInputElement>("input")?.value;

describe("the share links manager: the switch for copied links", () => {
  it.each([
    ["an Admin", "admin", false],
    ["an Owner", "owner", true],
  ])("is offered to %s: %s %s", async (_name, role, offered) => {
    stubApi({ workspaces: roleOf(role) });
    const { host } = await openApp(PATH);
    expect(toggle(host) !== null).toBe(offered);
  });

  it("turns on at once, and asks before it turns off", async () => {
    let enabled = false;
    const stub = stubApi({
      workspaces: roleOf("owner"),
      handedLinks: () => json({ data: { enabled } }),
      setHandedLinks: () => {
        enabled = !enabled;
        return json({ data: { enabled } });
      },
    });
    const { host } = await openApp(PATH);
    const sent = () => callsTo(stub, "PUT", `${BASE}/handed-links`).map(([, init]) => String(init?.body));
    click(toggle(host) as HTMLElement);
    await settle();
    expect(sent()).toEqual(['{"enabled":true}']);
    click(toggle(host) as HTMLElement);
    await settle();
    expect(sent()).toHaveLength(1);
    expect(dialog().textContent).toContain("Links copied by hand stop working at once.");
    click(byText(dialog(), "button", "Stop and end them"));
    await settle();
    expect(sent()).toEqual(['{"enabled":true}', '{"enabled":false}']);
  });
});

describe("the share links manager: copying a link", () => {
  it.each([
    ["off with mail", false, undefined, ["Send a link", "Resend"], ["Show a link", "Show a new link"]],
    ["on with mail", true, undefined, ["Send a link", "Resend", "Show a link", "Show a new link"], []],
    ["on with no mail", true, noMail, ["Show a link", "Show a new link"], ["Send a link", "Resend"]],
    ["off with no mail", false, noMail, [], ["Send a link", "Resend", "Show a link", "Show a new link"]],
  ])("offers the right buttons when it is %s", async (_name, enabled, signUpMode, there, gone) => {
    stubApi({
      workspaces: roleOf("admin"),
      ...(enabled ? { handedLinks: on } : {}),
      ...(signUpMode ? { signUpMode } : {}),
    });
    const { host } = await openApp(PATH);
    const labels = [...host.querySelectorAll("button")].map((one) => one.textContent);
    expect(there.filter((label) => !labels.includes(label))).toEqual([]);
    expect(gone.filter((label) => labels.includes(label))).toEqual([]);
    const named = host.textContent?.includes('An Owner can turn on "The team may copy approval links');
    expect(named).toBe(!enabled && signUpMode === noMail);
  });

  it("makes a new link from a live review grant's row, for its contact", async () => {
    const stub = stubApi({ workspaces: roleOf("admin"), handedLinks: on });
    const { host } = await openApp(PATH);
    click(byText(grantWith(host, "Not opened"), "button", "Show a new link"));
    await settle();
    click(byText(dialog(), "button", "Show the link"));
    await settle();
    const [call] = callsTo(stub, "POST", "/grants/handed");
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({ contact_id: PORTAL_CONTACTS[0]?.id });
  });

  it.each([
    ["a handed link", { handed: true }, "Handed over"],
    ["a handed link whose maker lost the right", { handed: true, stopped: true }, "Stopped"],
  ])("lists %s", async (_name, facts, words) => {
    const grant = { ...PORTAL_GRANTS[1], ...facts };
    stubApi({ workspaces: roleOf("admin"), handedLinks: on, portalGrants: pageOf([grant]) });
    const { host } = await openApp(PATH);
    const row = grantRows(host)[0]?.textContent ?? "";
    expect(row).toContain(words);
    expect(row).not.toContain("Not opened");
  });
});

describe("the share links manager: the link shown once", () => {
  it("says what follows before it makes anything, then shows the link once", async () => {
    const stub = stubApi({ workspaces: roleOf("admin"), handedLinks: on });
    const { host } = await openApp(PATH);
    click(byText(host, "button", "Show a link"));
    await settle();
    expect(dialog().textContent).toContain("A link for Client One");
    expect(dialog().textContent).toContain("Send it only to the client");
    expect(callsTo(stub, "POST", "/grants/handed")).toHaveLength(0);
    click(byText(dialog(), "button", "Show the link"));
    await settle();
    const [call] = callsTo(stub, "POST", "/grants/handed");
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({ contact_id: PORTAL_CONTACTS[0]?.id });
    expect(LINK_FIELD()).toBe(HANDED_URL);
    expect(dialog().textContent).toContain("You see this link only once.");
    click(byText(dialog(), "button", "Done"));
    await settle();
    expect(document.body.innerHTML).not.toContain("hhhhhhhhhh");
  });
});

describe("the share links manager: a link that cannot be made", () => {
  it.each([
    [
      "copying was turned off",
      "handed_links_off",
      "Copying links is turned off",
      "ask the Owner to allow it.",
    ],
  ])("has words for a link refused because %s", async (_name, reason, what, meaning) => {
    stubApi({
      workspaces: roleOf("admin"),
      handedLinks: on,
      handGrant: () => refusal("conflict", 409, { reason }),
    });
    const { host } = await openApp(PATH);
    click(byText(host, "button", "Show a link"));
    await settle();
    click(byText(dialog(), "button", "Show the link"));
    await settle();
    expect(dialog().textContent).toContain(what);
    expect(dialog().textContent).toContain(meaning);
  });
});

describe("the share links manager: a lost answer", () => {
  it("says the link was already made when its answer was lost, and offers a new one under a new key", async () => {
    let answers = 0;
    const stub = stubApi({
      workspaces: roleOf("admin"),
      handedLinks: on,
      handGrant: () => {
        answers += 1;
        if (answers === 1) return refusal("internal_error", 500);
        if (answers === 2) return refusal("conflict", 409, { reason: "idempotency_key_consumed" });
        return json({ data: { url: HANDED_URL } }, 201);
      },
    });
    const { host } = await openApp(PATH);
    click(byText(host, "button", "Show a link"));
    await settle();
    click(byText(dialog(), "button", "Show the link"));
    await settle();
    click(byText(dialog(), "button", "Show the link"));
    await settle();
    expect(dialog().textContent).toContain("The link was already made.");
    click(byText(dialog(), "button", "Show a new link"));
    await settle();
    const keys = callsTo(stub, "POST", "/grants/handed").map(([, init]) =>
      new Headers(init?.headers).get("idempotency-key"),
    );
    expect([keys[1] === keys[0], keys[2] === keys[0]]).toEqual([true, false]);
    expect(LINK_FIELD()).toBe(HANDED_URL);
  });
});
