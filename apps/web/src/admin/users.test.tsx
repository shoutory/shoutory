import { afterEach, describe, expect, it } from "vitest";
import {
  byText,
  callsTo,
  click,
  closeApp,
  confirmPassword,
  json,
  needsPasswordFor,
  openAdmin,
  pageOf,
  settle,
} from "../../test/support/app";

afterEach(closeApp);

const SUSPENSION = "/api/v1/admin/users/u2/suspension";
const user = (change: Record<string, unknown>) => ({
  id: "u2",
  name: "Mona Reader",
  email: "mona@example.test",
  created_at: "2026-11-01T09:00:00.000Z",
  last_sign_in_at: "2026-12-02T08:30:00.000Z",
  suspended_at: null,
  ...change,
});
const withUsers = (rows: unknown[]) => ({ lifecycle: { users: pageOf(rows) } });
const SUSPENDED = "2026-12-01T00:00:00Z";

describe("the operator's users", () => {
  it("lists each user with status and last sign-in in UTC, or Never", async () => {
    const idle = user({ id: "u3", name: "Idle Person", last_sign_in_at: null, suspended_at: SUSPENDED });
    const { host } = await openAdmin("/admin/users", withUsers([user({}), idle]));
    const first = host.querySelector('[data-testid="user-u2"]') as HTMLElement;
    const second = host.querySelector('[data-testid="user-u3"]') as HTMLElement;
    expect(first.getAttribute("data-state")).toBe("active");
    expect(first.querySelector('[data-testid="last-sign-in"]')?.textContent).toMatch(/December 2, 2026.*UTC/);
    expect(second.getAttribute("data-state")).toBe("suspended");
    expect(second.querySelector('[data-testid="last-sign-in"]')?.textContent).toBe("Never");
  });

  it("offers no impersonation and shows an empty state when there are no users", async () => {
    const { host } = await openAdmin("/admin/users", withUsers([]));
    expect(host.textContent).toMatch(/No users/);
    expect(host.textContent).not.toMatch(/impersonat/i);
  });

  it("suspends after a confirmation and one password check with a keyed request", async () => {
    const stepped = needsPasswordFor("suspend", () => json({ data: { id: "u2", suspended: true } }));
    const { host, stub } = await openAdmin("/admin/users", {
      ...stepped,
      lifecycle: { ...stepped.lifecycle, users: pageOf([user({})]) },
    });
    click(host.querySelector('[data-testid="suspend-u2"]') as HTMLElement);
    await settle();
    expect(document.querySelector('[role="dialog"]')?.textContent).toMatch(/signed out everywhere/);
    click(byText(document.body, '[role="dialog"] button', "Suspend"));
    await settle();
    await confirmPassword();
    const posts = callsTo(stub, "POST", SUSPENSION);
    expect(posts.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
      { suspended: true },
      { suspended: true },
    ]);
    expect(new Headers(posts[0]?.[1]?.headers).get("Idempotency-Key")).toBeTruthy();
  });

  it("lifts a suspension with a keyed request and no confirmation", async () => {
    const { host, stub } = await openAdmin("/admin/users", withUsers([user({ suspended_at: SUSPENDED })]));
    click(host.querySelector('[data-testid="lift-u2"]') as HTMLElement);
    await settle();
    const posts = callsTo(stub, "POST", SUSPENSION);
    expect(posts.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([{ suspended: false }]);
    expect(new Headers(posts[0]?.[1]?.headers).get("Idempotency-Key")).toBeTruthy();
  });
});
