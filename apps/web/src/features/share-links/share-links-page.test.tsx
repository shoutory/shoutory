import { afterEach, describe, expect, it } from "vitest";
import {
  byText,
  callsTo,
  click,
  closeApp,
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
