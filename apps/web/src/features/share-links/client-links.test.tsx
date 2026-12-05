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

describe("making a client link", () => {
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
    expect(dialog().textContent).toContain("Revoke one first");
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
    expect(host.textContent).not.toContain("Calendar and post links");
    await openApp(`/w/w1/posts/${POST}`);
    await settle();
    expect(byId("make-preview-link")).toBeNull();
  });
});
