import { afterEach, describe, expect, it } from "vitest";
import { callsTo, click, closeApp, openAdmin, pageOf, settle } from "../../test/support/app";

afterEach(closeApp);

const row = (change: Record<string, unknown>) => ({
  workspace_id: "w9",
  organization_id: "o1",
  name: "Acme Nine",
  member_count: 4,
  post_count: 120,
  deletion_requested_at: null,
  purge_due_at: null,
  archived_at: null,
  channels: 3,
  stored_bytes: 5_242_880,
  published_30d: 12,
  // The page shows the viewer's own day: at this hour it is still the 18th as far east as GMT+13:45.
  last_published_at: "2026-11-18T10:00:00.000Z",
  ...change,
});
const withRows = (rows: unknown[]) => ({ lifecycle: { adminWorkspaces: pageOf(rows) } });
const GRACE = {
  deletion_requested_at: "2099-12-01T09:00:00.000Z",
  purge_due_at: "2099-12-31T09:00:00.000Z",
  archived_at: "2099-12-01T09:00:00.000Z",
};

describe("the operator's workspaces", () => {
  it("lists sizes and the state, naming the purge day in the reader's own zone for one in its grace", async () => {
    localStorage.setItem("shoutory.zone", "Asia/Riyadh");
    const rows = [row({}), row({ workspace_id: "w8", name: "Acme Eight", ...GRACE })];
    const { host } = await openAdmin("/admin/workspaces", withRows(rows));
    const kept = host.querySelector('[data-testid="workspace-w9"]') as HTMLElement;
    const deleting = host.querySelector('[data-testid="workspace-w8"]') as HTMLElement;
    expect(kept.textContent).toMatch(/4.*120.*Active/);
    expect(deleting.getAttribute("data-state")).toBe("deleting");
    expect(deleting.textContent).toMatch(/purged after December 31, 2099/);
    expect(deleting.textContent).not.toContain("GMT");
  });

  it("shows each workspace's channels, stored bytes and publishing, and has words for never", async () => {
    const never = row({ workspace_id: "w8", stored_bytes: 0, published_30d: 0, last_published_at: null });
    const { host } = await openAdmin("/admin/workspaces", withRows([row({}), never]));
    const cells = (id: string) =>
      [...host.querySelectorAll(`[data-testid="workspace-${id}"] [data-size]`)].map(
        (cell) => cell.querySelector("[data-value]")?.textContent,
      );
    expect(cells("w9")).toEqual(["3", "5 MB", "12", expect.stringContaining("November 18, 2026")]);
    expect(cells("w8")).toEqual(["3", "0 bytes", "0", "Nothing published yet"]);
  });

  it("says a workspace past its grace is held by operations, and offers no restore for it", async () => {
    const past = {
      deletion_requested_at: "2026-10-01T09:00:00.000Z",
      purge_due_at: "2026-10-31T09:00:00.000Z",
      archived_at: "2026-10-01T09:00:00.000Z",
    };
    const { host } = await openAdmin(
      "/admin/workspaces",
      withRows([row({ workspace_id: "w7", name: "Acme Seven", ...past, held_by_operations: true })]),
    );
    const held = host.querySelector('[data-testid="workspace-w7"]') as HTMLElement;
    expect(held.getAttribute("data-state")).toBe("held");
    expect(held.textContent).toMatch(/held by operations/i);
    expect(host.querySelector('[data-testid="restore-w7"]')).toBeNull();
  });

  it("offers a restore only for a workspace in its grace, and sends it with a key", async () => {
    const { host, stub } = await openAdmin(
      "/admin/workspaces",
      withRows([row({}), row({ workspace_id: "w8", name: "Acme Eight", ...GRACE })]),
    );
    expect(host.querySelector('[data-testid="restore-w9"]')).toBeNull();
    click(host.querySelector('[data-testid="restore-w8"]') as HTMLElement);
    await settle();
    const posts = callsTo(stub, "POST", "/api/v1/admin/workspaces/w8/restore");
    expect(posts).toHaveLength(1);
    expect(new Headers(posts[0]?.[1]?.headers).get("Idempotency-Key")).toBeTruthy();
  });

  it("shows an empty state", async () => {
    const { host } = await openAdmin("/admin/workspaces", withRows([]));
    expect(host.textContent).toMatch(/No workspaces/);
  });
});
