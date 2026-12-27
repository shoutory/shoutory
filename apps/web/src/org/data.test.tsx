import { afterEach, describe, expect, it } from "vitest";
import {
  callsTo,
  click,
  closeApp,
  confirmPassword,
  json,
  needsPasswordFor,
  ORGS,
  openApp,
  pageOf,
  settle,
  stubApi,
  type,
} from "../../test/support/app";

afterEach(closeApp);

const DELETION = "/api/v1/organizations/o1/deletion";
const IN_GRACE = {
  data: { requested_at: "2026-12-01T09:00:00.000Z", purge_after: "2026-12-31T09:00:00.000Z" },
};
const as = (role: string) => ({
  organizations: pageOf(ORGS.map((org) => (org.id === "o1" ? { ...org, org_role: role } : org))),
});

async function open(api = {}, role = "owner") {
  const stub = stubApi({ ...as(role), ...api });
  const opened = await openApp("/o/o1/data");
  await settle();
  return { stub, ...opened };
}
const dialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]') as HTMLElement;
const field = () =>
  dialog().querySelector<HTMLInputElement>('[data-testid="typed-confirm-input"]') as HTMLInputElement;

describe("the organization data screen", () => {
  it("offers the Owner a way to each workspace's export and a delete button", async () => {
    const { host } = await open();
    const links = [...host.querySelectorAll('main a[href$="/settings/data"]')].map((a) =>
      a.getAttribute("href"),
    );
    expect(links).toEqual(["/w/w1/settings/data", "/w/w2/settings/data"]);
    expect(host.querySelector('[data-testid="org-deletion-open"]')).not.toBeNull();
  });

  it("tells an organization admin that only the Owner can delete, with no button and no read of the state", async () => {
    const { host, stub } = await open({}, "admin");
    expect(host.querySelector('[data-testid="org-data-owner-only"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="org-deletion-open"]')).toBeNull();
    expect(callsTo(stub, "GET", DELETION)).toHaveLength(0);
  });

  it("sends the typed organization name with a key after the password check", async () => {
    const { host, stub } = await open(
      needsPasswordFor("deleteOrg", () =>
        json({ data: { id: "o1", purge_after: "2027-01-10T09:00:00.000Z" } }, 201),
      ),
    );
    click(host.querySelector('[data-testid="org-deletion-open"]') as HTMLElement);
    await settle();
    const submit = dialog().querySelector<HTMLElement>('[data-testid="typed-confirm-submit"]') as HTMLElement;
    expect(submit.getAttribute("aria-disabled")).toBe("true");
    type(field(), "Acme Agency");
    await settle();
    click(submit);
    await settle();
    await confirmPassword();
    const posts = callsTo(stub, "POST", DELETION);
    expect(posts.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
      { typed_name: "Acme Agency" },
      { typed_name: "Acme Agency" },
    ]);
    expect(new Headers(posts[0]?.[1]?.headers).get("Idempotency-Key")).toBeTruthy();
  });

  it("in its grace states the day in the reader's own zone and restores with a keyed request, hiding the delete button", async () => {
    localStorage.setItem("shoutory.zone", "Asia/Riyadh");
    const { host, stub } = await open({ lifecycle: { orgGrace: () => json(IN_GRACE) } });
    expect(host.querySelector('[data-testid="org-deletion-state"]')?.textContent).toMatch(
      /December 31, 2026.*12:00.*GMT\+3/,
    );
    expect(host.querySelector('[data-testid="org-deletion-open"]')).toBeNull();
    click(host.querySelector('[data-testid="org-deletion-restore"]') as HTMLElement);
    await settle();
    const restores = callsTo(stub, "POST", `${DELETION}/restore`);
    expect(restores).toHaveLength(1);
    expect(new Headers(restores[0]?.[1]?.headers).get("Idempotency-Key")).toBeTruthy();
  });
});
