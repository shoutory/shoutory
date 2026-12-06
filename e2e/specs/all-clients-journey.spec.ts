import { expect, test } from "@playwright/test";
import { founderClient, loadFounder } from "../support/journey";
import { CONNECTORS } from "../support/publishing";
import { setPreferences } from "../support/screens";

// The all-clients screens on the real API, for the person who owns an organization with more than one client. The
// screens' states, accessibility and layout come from the screen catalogue.
test("a write started from All clients asks which client first", async ({ page }) => {
  const client = await founderClient(page);
  await page.goto(`/o/${client.organization}`);
  // By workspace, not by name: other specs leave clients whose names contain this one.
  await expect(page.locator(`[data-testid="all-clients-row"][data-workspace="${client.id}"]`)).toBeVisible();
  await page.getByTestId("all-clients-new-post").click();
  await page.getByTestId("all-clients-new-post-client").click();
  await page.getByTestId(`all-clients-new-post-client-${client.id}`).click();
  await page.getByTestId("all-clients-new-post-go").click();
  await expect(page).toHaveURL(new RegExp(`/w/${client.id}/posts/new$`));
});

test("the roll-up calendar filters by client and works in RTL", async ({ page }) => {
  const client = await founderClient(page);
  await setPreferences(page, "ar", "light");
  await page.goto(`/o/${client.organization}/calendar`);
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  const asked = page.waitForRequest((request) => request.url().includes(`clients=${client.id}`));
  await page.getByTestId("all-calendar-client").click();
  await page.getByTestId(`all-calendar-client-${client.id}`).click();
  await asked;
  await expect(page.getByTestId("all-calendar")).toBeVisible();
});

const fixed = (body: unknown) => ({ contentType: "application/json", body: JSON.stringify(body) });
const isRead = (organization: string, part: string) => (url: URL) =>
  url.pathname === `/api/v1/organizations/${organization}/all-clients${part}`;

test("a connected channel's own screen shows its health, capability snapshot, quota use and recent operations", async ({
  page,
}) => {
  const founder = await loadFounder();
  const channel = await CONNECTORS.mastodon(page, founder.workspace.id);
  await page.route(`**/api/v1/workspaces/${founder.workspace.id}/channels/${channel}/detail`, (route) =>
    route.fulfill(
      fixed({
        data: {
          snapshot: {
            api_version: "v2",
            sunset_at: null,
            capabilities: ["text", "image"],
            observed_at: "2026-12-05T10:00:00.000Z",
          },
          operations: [
            { id: "op1", kind: "publish", state: "published", updated_at: "2026-12-05T11:00:00.000Z" },
          ],
          quotas: [{ name: "posts", capacity: 300, window_seconds: 3600, used: 12 }],
        },
      }),
    ),
  );
  await page.goto(`/w/${founder.workspace.id}/channels/${channel}`);
  await expect(page.getByTestId("detail-state")).toBeVisible();
  await expect(page.getByTestId("detail-snapshot")).toBeVisible();
  await expect(page.getByTestId("detail-quotas")).toBeVisible();
  await expect(page.getByTestId("detail-operations")).toBeVisible();
});

// The steps are the person's own actions, counted as they are taken: open the list, then press Reconnect in the row. The
// provider's consent page is the provider's own step and is not counted.
test("each channel row of the health list offers a reconnect that starts in its own client (two steps)", async ({
  page,
}) => {
  const client = await founderClient(page);
  const row = (n: number, state: string) => ({
    workspace_id: client.id,
    channel_id: `0190a000-0000-7000-8000-00000000130${n}`,
    workspace_name: client.name,
    workspace_colour: null,
    display_name: `Reconnect channel ${n}`,
    nickname: null,
    provider_id: "fixture_oauth",
    provider_name: "Fixture Network",
    secret_kind: null,
    connection_state: state,
    reconnect_deadline: state === "connected" ? null : "2099-06-01T09:00:00.000Z",
    token_expires_at: state === "connected" ? "2099-05-01T09:00:00.000Z" : null,
    can_reconnect: true,
  });
  const rows = [row(1, "needs_reconnect"), row(2, "connected")];
  await page.route(isRead(client.organization, "/channels"), (route) =>
    route.fulfill(fixed({ data: rows, meta: { next_cursor: null } })),
  );
  const started: unknown[] = [];
  await page.route(`**/api/v1/workspaces/${client.id}/connect/fixture_oauth/start`, (route) => {
    started.push(route.request().postDataJSON());
    return route.fulfill(fixed({ data: { authorize_url: "https://provider.example.test/authorize" } }));
  });
  await page.route("https://provider.example.test/**", (route) =>
    route.fulfill({ contentType: "text/html", body: "<html><body>provider</body></html>" }),
  );
  let steps = 1;
  await page.goto(`/o/${client.organization}/channels`);
  const listed = page.getByTestId("all-channels-row");
  await expect(listed).toHaveCount(rows.length);
  for (const one of await listed.all()) await expect(one.getByTestId("card-reconnect")).toBeVisible();
  steps += 1;
  await listed.first().getByTestId("card-reconnect").click();
  await expect(page).toHaveURL(/provider\.example\.test\/authorize/);
  expect(started).toEqual([{ channel_id: rows[0]?.channel_id }]);
  expect(steps).toBe(2);
});

// Open the queue, select the request, press Approve selected, confirm; the answer names the outcome.
test("a request is approved from the all-clients queue in four steps", async ({ page }) => {
  const client = await founderClient(page);
  const request = {
    workspace_id: client.id,
    workspace_name: client.name,
    workspace_colour: null,
    request_id: "0190a000-0000-7000-8000-0000000014b1",
    post_id: "0190a000-0000-7000-8000-0000000014c1",
    kind: "publish",
    version_no: 1,
    created_at: "2026-01-01T09:00:00.000Z",
    may_decide: true,
    stale: false,
    preview: "A post waiting for the approver",
    channels: ["Journey Page"],
  };
  let waiting = [request];
  await page.route(isRead(client.organization, "/approvals"), (route) =>
    route.fulfill(fixed({ data: waiting, meta: { next_cursor: null } })),
  );
  const sent: unknown[] = [];
  await page.route(`**/api/v1/workspaces/${client.id}/approval-requests/bulk-approve`, (route) => {
    sent.push(route.request().postDataJSON());
    waiting = [];
    return route.fulfill(
      fixed({ data: { results: [{ request_id: request.request_id, outcome: "approved" }] } }),
    );
  });
  let steps = 1;
  await page.goto(`/o/${client.organization}/approvals`);
  await expect(page.getByTestId("all-approvals-row")).toHaveCount(1);
  steps += 1;
  await page.getByTestId("all-approvals-row").locator("label").click();
  steps += 1;
  await page.getByTestId("all-approvals-bulk").click();
  steps += 1;
  await page.getByTestId("approval-bulk-confirm").click();
  await expect(page.getByTestId("approval-bulk-result")).toHaveAttribute("data-outcome", "approved");
  expect(sent).toEqual([{ request_ids: [request.request_id] }]);
  expect(steps).toBe(4);
});
