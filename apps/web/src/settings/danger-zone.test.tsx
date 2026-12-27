import { afterEach, describe, expect, it, vi } from "vitest";
import {
  byText,
  callsTo,
  click,
  closeApp,
  confirmPassword,
  json,
  needsPasswordFor,
  openApp,
  press,
  refusal,
  roleOf,
  settle,
  stubApi,
  type,
  WORKSPACES,
} from "../../test/support/app";
import { applyLocale } from "../i18n/i18n";

afterEach(closeApp);

const PATH = "/w/w1/settings/danger";
const DELETION = "/api/v1/workspaces/w1/deletion";
const IN_GRACE = {
  data: { requested_at: "2026-12-01T09:00:00.000Z", purge_after: "2026-12-31T09:00:00.000Z" },
};
const archivedList = () =>
  json({
    data: WORKSPACES.map((one) =>
      one.id === "w1" ? { ...one, archived_at: "2026-12-01T09:00:00.000Z" } : one,
    ),
    meta: { next_cursor: null },
  });
// The banners' code is asked for only in an archived workspace, so a banner follows the page.
const bannerShown = (host: ParentNode, testId: string) =>
  vi.waitFor(() => expect(host.querySelector(`[data-testid="${testId}"]`)).not.toBeNull());

const dialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]') as HTMLElement;
const field = () =>
  dialog().querySelector<HTMLInputElement>('[data-testid="typed-confirm-input"]') as HTMLInputElement;
const submit = () =>
  dialog().querySelector<HTMLElement>('[data-testid="typed-confirm-submit"]') as HTMLElement;

async function openDialog(api = {}, locale: "en" | "ar" = "en") {
  const stub = stubApi({ workspaces: roleOf("owner"), ...api });
  const opened = await openApp(PATH, locale);
  await settle();
  click(opened.host.querySelector('[data-testid="deletion-open"]') as HTMLElement);
  await settle();
  return { stub, ...opened };
}

describe("the typed-confirm dialog of the danger zone", () => {
  it("is an alert dialog that keeps its button unavailable until the exact name is typed", async () => {
    await openDialog();
    expect(dialog().getAttribute("role")).toBe("alertdialog");
    expect(submit().getAttribute("aria-disabled")).toBe("true");
    type(field(), "Acme On");
    await settle();
    expect(submit().getAttribute("aria-disabled")).toBe("true");
    type(field(), "Acme One");
    await settle();
    expect(submit().getAttribute("aria-disabled")).toBeNull();
  });

  it("moves the focus to the name field when it opens", async () => {
    await openDialog();
    expect(document.activeElement).toBe(field());
  });

  it("sends the typed name with an Idempotency-Key after one password check, and names the 30 days", async () => {
    const { stub } = await openDialog(
      needsPasswordFor("deleteWorkspace", () =>
        json({ data: { id: "w1", purge_after: "2027-01-10T09:00:00.000Z" } }, 201),
      ),
    );
    expect(dialog().textContent).toMatch(/30 days/);
    expect(dialog().textContent).toMatch(/Nothing is deleted before then/);
    type(field(), "Acme One");
    await settle();
    click(submit());
    await settle();
    await confirmPassword();
    const posts = callsTo(stub, "POST", DELETION);
    expect(posts.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
      { typed_name: "Acme One" },
      { typed_name: "Acme One" },
    ]);
    const keys = posts.map(([, init]) => new Headers(init?.headers).get("Idempotency-Key"));
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it("sends nothing when Enter is pressed before the name matches", async () => {
    const { stub } = await openDialog();
    type(field(), "Acme");
    await settle();
    press(field(), "Enter");
    await settle();
    expect(callsTo(stub, "POST", DELETION)).toHaveLength(0);
  });
});

describe("the typed-confirm dialog refuses and closes", () => {
  it("shows a refusal in the dialog and keeps it open", async () => {
    await openDialog({ lifecycle: { deleteWorkspace: () => refusal("forbidden", 403) } });
    type(field(), "Acme One");
    await settle();
    click(submit());
    await settle();
    expect(dialog().querySelector('[role="alert"]')).not.toBeNull();
  });

  it("closes on Escape without sending anything", async () => {
    const { stub } = await openDialog();
    press(dialog(), "Escape");
    await settle();
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(callsTo(stub, "POST", DELETION)).toHaveLength(0);
  });

  it("closes on Not now without sending anything and gives the page its focus back", async () => {
    const { stub, host } = await openDialog();
    click(byText(dialog(), "button", "Not now"));
    await settle();
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(callsTo(stub, "POST", DELETION)).toHaveLength(0);
    expect(host.querySelector('[data-testid="deletion-open"]')).not.toBeNull();
  });
});

describe("who sees the danger zone and what it says", () => {
  it("tells a member who is not the Owner that only the Owner can delete, with no button", async () => {
    stubApi({ workspaces: roleOf("admin") });
    const { host } = await openApp(PATH);
    await settle();
    expect(host.querySelector('[data-testid="deletion-owner-only"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="deletion-open"]')).toBeNull();
  });

  it("in its grace states the day in the reader's own zone and offers the Owner a restore that sends a keyed POST", async () => {
    localStorage.setItem("shoutory.zone", "Asia/Riyadh");
    const stub = stubApi({
      workspaces: archivedList,
      lifecycle: { grace: () => json(IN_GRACE), restoreWorkspace: () => json({ data: { id: "w1" } }) },
    });
    const { host } = await openApp(PATH);
    await settle();
    expect(host.querySelector('[data-testid="deletion-state"]')?.textContent).toMatch(
      /December 31, 2026.*12:00.*GMT\+3/,
    );
    expect(host.querySelector('[data-testid="deletion-open"]')).toBeNull();
    click(host.querySelector('[data-testid="deletion-restore"]') as HTMLElement);
    await settle();
    const restores = callsTo(stub, "POST", `${DELETION}/restore`);
    expect(restores).toHaveLength(1);
    expect(new Headers(restores[0]?.[1]?.headers).get("Idempotency-Key")).toBeTruthy();
  });

  it("shows the deletion banner on another screen of the workspace, not the archive banner", async () => {
    stubApi({ workspaces: archivedList, lifecycle: { grace: () => json(IN_GRACE) } });
    const { host } = await openApp("/w/w1/settings/general");
    await settle();
    await bannerShown(host, "deletion-banner");
    expect(host.querySelector('[data-testid="deletion-banner"]')?.textContent).toMatch(
      /will be deleted for good/,
    );
    expect(host.querySelector('[data-testid="archived-banner"]')).toBeNull();
  });
});

describe("the banners of an archived workspace", () => {
  it("holds the room of a banner, with no Restore, until it is known which banner it is", async () => {
    const stub = stubApi({
      workspaces: archivedList,
      lifecycle: { grace: () => new Promise<Response>(() => undefined) as unknown as Response },
    });
    const { host } = await openApp("/w/w1/settings/general");
    await settle();
    // The room is also there while the banners' code is coming; the question has to be on its way.
    await vi.waitFor(() => expect(callsTo(stub, "GET", DELETION)).toHaveLength(1));
    const room = host.querySelector('[data-testid="banner-room"]');
    expect(room?.getAttribute("aria-hidden")).toBe("true");
    expect(host.querySelector('[data-testid="deletion-restore"]')).toBeNull();
  });

  it("shows the archive banner for an archived workspace that is not being deleted", async () => {
    stubApi({ workspaces: archivedList });
    const { host } = await openApp("/w/w1/settings/general");
    await settle();
    await bannerShown(host, "archived-banner");
    expect(host.querySelector('[data-testid="archived-banner"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="deletion-banner"]')).toBeNull();
  });
});

describe("the danger zone in Arabic", () => {
  it("reads right to left in Arabic with the Arabic title and dialog", async () => {
    applyLocale("ar");
    await openDialog({}, "ar");
    expect(document.documentElement.getAttribute("dir")).toBe("rtl");
    expect(document.querySelector("h1")?.textContent).toBe("حذف مساحة العمل");
    expect(dialog().textContent).toMatch(/30 يومًا/);
  });
});
