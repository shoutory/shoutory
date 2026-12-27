import { afterEach, describe, expect, it } from "vitest";
import {
  byText,
  callsTo,
  click,
  closeApp,
  json,
  openApp,
  pageOf,
  refusal,
  roleOf,
  SHARE_URL,
  settle,
  stubApi,
  type,
  WORKSPACES,
} from "../../../test/support/app";

afterEach(closeApp);

const PATH = "/w/w1/settings/share-links";
const LINKS = "/api/v1/workspaces/w1/share-links";
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]') as HTMLElement;
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const rows = (host: HTMLElement) => [
  ...host.querySelectorAll<HTMLElement>('[data-testid="client-link-row"]'),
];
const row = (over: Record<string, unknown> = {}) => ({
  id: "s1",
  kind: "calendar",
  expires_at: "2099-12-01T10:00:00.000Z",
  revoked_at: null,
  consumed_at: null,
  created_at: "2026-11-21T10:00:00.000Z",
  post_title: null,
  ...over,
});
const listing = (data: unknown[]) => () => json({ data, meta: { next_cursor: null } });

describe("the client links list", () => {
  it("tells a preview by its post and a calendar by its date, with the status and a revoke only while live", async () => {
    stubApi({
      workspaces: roleOf("admin"),
      shareLinks: listing([
        row({
          id: "p1",
          kind: "preview",
          post_title: "Launch day post",
          consumed_at: "2026-11-22T10:00:00.000Z",
        }),
        row({ id: "c1" }),
        row({ id: "c2", revoked_at: "2026-11-23T10:00:00.000Z" }),
      ]),
    });
    const { host } = await openApp(PATH);
    const [preview, live, revoked] = rows(host);
    expect(host.textContent).toContain("Shared links");
    expect(preview?.textContent).toContain("Post preview: Launch day post");
    expect(preview?.textContent).toContain("Opened");
    expect(live?.textContent).toContain("Calendar");
    expect(live?.textContent).toContain("Active");
    expect(live?.textContent).toContain("Revoke");
    expect(revoked?.textContent).toContain("Revoked");
    expect(revoked?.textContent).not.toContain("Revoke ");
    expect(revoked?.querySelector("button")).toBeNull();
  });
});

describe("the table of client links", () => {
  it("names its columns in a header row, and names each revoke button by its link", async () => {
    stubApi({
      workspaces: roleOf("admin"),
      shareLinks: listing([
        row({ id: "p1", kind: "preview", post_title: "Launch day post" }),
        row({ id: "c1" }),
      ]),
    });
    const { host } = await openApp(PATH);
    const table = host.querySelector('table[aria-label="Client links"]') as HTMLElement;
    const header = [...table.querySelectorAll("thead th")].map((cell) => cell.textContent);
    expect(header).toEqual(["Link", "Status", "Works until", "Action"]);
    const names = rows(host).map((live) => {
      const button = live.querySelector("button") as HTMLElement;
      const ids = (button.getAttribute("aria-labelledby") ?? "").split(" ");
      return ids.map((id) => document.getElementById(id)?.textContent).join(" ");
    });
    expect(names[0]).toContain("Revoke");
    expect(names[0]).toContain("Post preview: Launch day post");
    expect(names[1]).toContain("Calendar");
    expect(names[0]).not.toEqual(names[1]);
  });

  it("filters by kind through the server", async () => {
    const stub = stubApi({ workspaces: roleOf("admin") });
    const { host } = await openApp(PATH);
    click(byId("client-link-kind") as HTMLElement);
    await settle();
    click(document.querySelector('[data-testid="client-link-kind-preview"]') as HTMLElement);
    await settle();
    expect(callsTo(stub, "GET", LINKS).at(-1)?.[0]).toContain("kind=preview");
    expect(host.textContent).toContain("No client links");
  });

  it("revokes only after the question is answered yes", async () => {
    const stub = stubApi({ workspaces: roleOf("admin"), shareLinks: listing([row()]) });
    const { host } = await openApp(PATH);
    click(byText(rows(host)[0] as HTMLElement, "button", "Revoke"));
    await settle();
    expect(callsTo(stub, "POST", "/revoke")).toHaveLength(0);
    click(byText(dialog(), "button", "Revoke"));
    await settle();
    expect(callsTo(stub, "POST", "/share-links/s1/revoke")).toHaveLength(1);
  });
});

const sentText = () =>
  new URL((dialog().querySelector('a[href^="https://wa.me/"]') as HTMLAnchorElement).href).searchParams.get(
    "text",
  );

describe("making a client link", () => {
  it("offers to send it, with a sentence that says what it opens", async () => {
    stubApi({ workspaces: roleOf("admin") });
    await openApp(PATH);
    click(byId("make-calendar-link") as HTMLElement);
    await settle();
    click(byId("client-link-create") as HTMLElement);
    await settle();
    expect(sentText()).toMatch(new RegExp(`^See the calendar of [^:]+:\\n${SHARE_URL}$`));
  });

  it("shows the link once with its warning, and keeps it out of the page after the dialog closes", async () => {
    const stub = stubApi({ workspaces: roleOf("admin") });
    const { host } = await openApp(PATH);
    click(byId("make-calendar-link") as HTMLElement);
    await settle();
    click(byId("client-link-create") as HTMLElement);
    await settle();
    expect(JSON.parse(String(callsTo(stub, "POST", LINKS)[0]?.[1]?.body))).toEqual({
      kind: "calendar",
      expires_in_days: 14,
    });
    expect((byId("client-link-address") as HTMLInputElement).value).toBe(SHARE_URL);
    expect(byId("client-link-once")?.textContent).toContain("shown only now");
    click(byText(dialog(), "button", "Done"));
    await settle();
    expect(host.innerHTML).not.toContain("cccccccccc");
    expect(document.body.innerHTML).not.toContain("cccccccccc");
  });
});

describe("the key of a client link", () => {
  it("sends one key for a submission and again on its retry, and a new key for another choice of days", async () => {
    let answers = 0;
    const stub = stubApi({
      workspaces: roleOf("admin"),
      createShareLink: () =>
        ++answers < 3 ? refusal("internal_error", 500) : json({ data: { url: SHARE_URL } }, 201),
    });
    await openApp(PATH);
    click(byId("make-calendar-link") as HTMLElement);
    await settle();
    click(byId("client-link-create") as HTMLElement);
    await settle();
    click(byId("client-link-create") as HTMLElement);
    await settle();
    click(byId("client-link-days") as HTMLElement);
    await settle();
    click(document.querySelector('[data-testid="client-link-days-30"]') as HTMLElement);
    await settle();
    click(byId("client-link-create") as HTMLElement);
    await settle();
    const keys = callsTo(stub, "POST", LINKS).map(([, init]) =>
      new Headers(init?.headers).get("idempotency-key"),
    );
    expect(keys).toHaveLength(3);
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect([keys[1] === keys[0], keys[2] === keys[0]]).toEqual([true, false]);
  });
});

describe("a client link that was already made or is still being made", () => {
  const press = async () => {
    click(byId("make-calendar-link") as HTMLElement);
    await settle();
    click(byId("client-link-create") as HTMLElement);
    await settle();
  };
  const keysOf = (stub: ReturnType<typeof stubApi>) =>
    callsTo(stub, "POST", LINKS).map(([, init]) => new Headers(init?.headers).get("idempotency-key"));

  it("says the link was made and is in the list, reloads the list, and drops the key", async () => {
    const stub = stubApi({
      workspaces: roleOf("admin"),
      createShareLink: () => refusal("conflict", 409, { reason: "idempotency_key_consumed" }),
    });
    await openApp(PATH);
    const listed = callsTo(stub, "GET", LINKS).length;
    await press();
    expect(dialog().textContent).toContain("The link was already made");
    expect(dialog().textContent).toContain("It is in the list");
    expect(callsTo(stub, "GET", LINKS).length).toBeGreaterThan(listed);
    click(byId("client-link-create") as HTMLElement);
    await settle();
    const keys = keysOf(stub);
    expect([keys.length, keys[0] === keys[1]]).toEqual([2, false]);
  });

  it("says the request is still running, and keeps the key for the next try", async () => {
    const stub = stubApi({
      workspaces: roleOf("admin"),
      createShareLink: () => refusal("conflict", 409, { reason: "idempotency_key_in_flight" }),
    });
    await openApp(PATH);
    await press();
    expect(dialog().textContent).toContain("That request is still running");
    click(byId("client-link-create") as HTMLElement);
    await settle();
    const keys = keysOf(stub);
    expect([keys.length, keys[0] === keys[1]]).toEqual([2, true]);
  });

  it("says both in Arabic", async () => {
    stubApi({
      workspaces: roleOf("admin"),
      createShareLink: () => refusal("conflict", 409, { reason: "idempotency_key_consumed" }),
    });
    await openApp(PATH, "ar");
    await press();
    expect(dialog().textContent).toContain("أُنشئ الرابط من قبل");
  });
});

describe("the form of a client link", () => {
  it.each([
    ["7", "7 أيام"],
    ["14", "14 يومًا"],
    ["90", "90 يومًا"],
  ])("writes %s days with the Arabic plural form of the number", async (count, words) => {
    stubApi({ workspaces: roleOf("admin") });
    await openApp(PATH, "ar");
    click(byId("make-calendar-link") as HTMLElement);
    await settle();
    click(byId("client-link-days") as HTMLElement);
    await settle();
    expect(document.querySelector(`[data-testid="client-link-days-${count}"]`)?.textContent).toBe(words);
  });

  it("says a workspace at its limit must revoke a link first", async () => {
    stubApi({ workspaces: roleOf("admin"), createShareLink: () => refusal("limit_reached", 409) });
    await openApp(PATH);
    click(byId("make-calendar-link") as HTMLElement);
    await settle();
    click(byId("client-link-create") as HTMLElement);
    await settle();
    expect(dialog().textContent).toContain("Remove one you no longer use");
  });
});

const provider = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  display_name: `Network ${id}`,
  lifecycle: "ga",
  auth_kind: "oauth2_pkce",
  connectable: true,
  linkable: true,
  needs_instance_host: false,
  needs_login_hint: false,
  needs_public_origin: false,
  secret_kind: null,
  capabilities: [],
  ...over,
});
const providers = () =>
  json({
    data: [
      provider("plain"),
      provider("hosted", { needs_instance_host: true }),
      provider("typed", { linkable: false, needs_login_hint: true }),
    ],
  });
const open = async (api: Parameters<typeof stubApi>[0] = {}) => {
  const stub = stubApi({ workspaces: roleOf("admin"), providers, ...api });
  const { host } = await openApp(PATH);
  await settle();
  return { stub, host };
};
const choose = async (id: string) => {
  click(byId("client-link-provider") as HTMLElement);
  await settle();
  click(document.querySelector(`[data-testid="client-link-provider-${id}"]`) as HTMLElement);
  await settle();
};

describe("the connect link form shows an example in each field", () => {
  it("names a server and an account before anything is typed", async () => {
    await open();
    click(byId("make-connect-link") as HTMLElement);
    await settle();
    await choose("hosted");
    const field = (id: string) =>
      document.querySelector<HTMLInputElement>(`[data-testid="${id}"] input, input[data-testid="${id}"]`);
    expect(["client-link-host", "client-link-expected"].map((id) => field(id)?.placeholder)).toEqual([
      "social.example",
      "name@social.example",
    ]);
  });
});

describe("making a connect link", () => {
  it("is offered only when a provider can be linked, and the dialog offers only those providers", async () => {
    await open();
    click(byId("make-connect-link") as HTMLElement);
    await settle();
    click(byId("client-link-provider") as HTMLElement);
    await settle();
    const offered = [...document.querySelectorAll('[data-testid^="client-link-provider-"]')].map(
      (option) => option.textContent,
    );
    expect(offered).toEqual(["Network plain", "Network hosted"]);
  });

  it("is not offered when no provider can be linked", async () => {
    await open({ providers: () => json({ data: [provider("typed", { linkable: false })] }) });
    expect(byId("make-connect-link")).toBeNull();
  });

  it("sends the provider and the account the agency expects, and asks for a host only where the provider has hosts", async () => {
    const { stub } = await open();
    click(byId("make-connect-link") as HTMLElement);
    await settle();
    expect(byId("client-link-host")).toBeNull();
    await choose("hosted");
    expect(byId("client-link-host")).not.toBeNull();
    type(
      document.querySelector(
        '[data-testid="client-link-host"] input, input[data-testid="client-link-host"]',
      ) as HTMLInputElement,
      "social.example",
    );
    type(
      document.querySelector(
        '[data-testid="client-link-expected"] input, input[data-testid="client-link-expected"]',
      ) as HTMLInputElement,
      "@agency-client",
    );
    click(byId("client-link-create") as HTMLElement);
    await settle();
    expect(JSON.parse(String(callsTo(stub, "POST", LINKS)[0]?.[1]?.body))).toEqual({
      kind: "connect",
      expires_in_days: 14,
      provider_id: "hosted",
      instance_host: "social.example",
      expected_account: "@agency-client",
    });
    expect((byId("client-link-address") as HTMLInputElement).value).toBe(SHARE_URL);
  });
});

describe("connect links in the list", () => {
  it("is told apart in the list by its provider, with a revoke while it lives and a filter for its kind", async () => {
    const { host } = await open({
      shareLinks: listing([row({ id: "k1", kind: "connect", provider_id: "plain", instance_host: null })]),
    });
    const [connect] = rows(host);
    expect(connect?.textContent).toContain("Connect link: Network plain");
    expect(connect?.textContent).toContain("Active");
    expect(connect?.textContent).toContain("Revoke");
    click(byId("client-link-kind") as HTMLElement);
    await settle();
    expect(document.querySelector('[data-testid="client-link-kind-connect"]')?.textContent).toBe(
      "Connect links",
    );
  });
});

describe("who is offered the links", () => {
  const POST = "0190a000-0000-7000-8000-00000000a001";
  const personal = pageOf(
    WORKSPACES.map((workspace) =>
      workspace.id === "w1" ? { ...workspace, organization_type: "personal" } : workspace,
    ),
  );

  it.each([
    ["an Editor", roleOf("editor")],
    ["a creator in a personal organization", personal],
  ])("%s gets no share links page and no share action on a post", async (_name, workspaces) => {
    stubApi({ workspaces });
    const { host } = await openApp(PATH);
    expect(byId("make-calendar-link")).toBeNull();
    expect(host.textContent).not.toContain("Shared links");
    await openApp(`/w/w1/posts/${POST}`);
    await settle();
    expect(byId("make-preview-link")).toBeNull();
  });
});
