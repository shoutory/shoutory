import type { Locator, Page } from "@playwright/test";

// The part Playwright's default takes from the project's name is fixed as `-visual` for both language projects, so the
// committed pictures keep their paths whatever the projects are called.
export const VISUAL_SNAPSHOT_PATH =
  "{snapshotDir}/{testFileDir}/{testFileName}-snapshots/{arg}-visual{-snapshotSuffix}{ext}";

const TOP_BAR = ['[data-testid="switcher-organization"]', '[data-testid="switcher-workspace"]'];
const HEADING = '[data-testid="workspace-name"]';

const cells = (table: string, ...columns: number[]): string[] =>
  columns.map((column) => `[data-testid="${table}"] tbody td:nth-child(${column})`);

// Only what differs from run to run is masked (random names, addresses, times, counts); the rest is compared.
const VOLATILE: Readonly<Record<string, readonly string[]>> = {
  workspace: [HEADING],
  "archived-workspace": [HEADING],
  profile: ['main input[name="name"]', 'main input[type="email"]'],
  security: cells("sessions-scroll", 1, 2),
  general: ['main input[name="name"]', 'main input[name="slug"]', '[data-testid="workspace-avatar"]'],
  members: [...cells("members-scroll", 1), ...cells("invitations-scroll", 1, 3)],
  // A custom role is named with a run's tag by the journeys, and its member and invitation counts follow them.
  roles: cells("roles-scroll", 1, 3, 4),
  "org-members": [...cells("org-members-scroll", 1), ...cells("org-invitations-scroll", 1, 3)],
  clients: cells("clients-scroll", 1, 2),
  // Other specs name users and workspaces with a run's random tag, and a user's last sign-in is the clock of the run.
  "org-data": ["main li a"],
  "admin-users": cells("users-scroll", 1, 3),
  "admin-workspaces": cells("workspaces-scroll", 1),
  // The logo picker shows the name of the organization's first workspace, which other specs seeded with a random one.
  "org-branding": ['[data-testid="branding-logo-workspace"]'],
  flags: ['[data-testid="flag-remove-by"]'],
  queue: [...cells("queue-scroll", 1, 3), "main dl > div:nth-child(-n+2) dd"],
  releases: ['[data-testid="release-migrations"]'],
  // The page shows the version the web build was made from, which moves with every release.
  about: ['[data-testid="about-version"]'],
};

// The server's own values that change from run to run keep the same shape every run: a time is shown at its length, a
// worker's id is as long and made of the same marks.
const FIXED_PAST = "2026-01-01T10:00:00.000Z";
const FIXED_FUTURE = "2099-01-01T10:00:00.000Z";
const FIXED_VERSION = "0.0.0";

type Json = Record<string, unknown>;
const rowsOf = (body: unknown): Json[] => {
  const inner = (body as { data?: unknown }).data ?? body;
  return Array.isArray(inner) ? (inner as Json[]) : [];
};

export async function freezeVolatileValues(page: Page): Promise<void> {
  const rewrite = async (pattern: RegExp, change: (body: Json, rows: Json[]) => void) => {
    await page.route(pattern, async (route) => {
      const answer = await route.fetch();
      if (!answer.ok()) return route.fulfill({ response: answer });
      const body = (await answer.json()) as Json;
      change(body, rowsOf(body));
      return route.fulfill({ response: answer, json: body });
    });
  };
  await rewrite(/\/invitations\?/, (_, rows) => {
    for (const row of rows) row.expires_at = FIXED_FUTURE;
  });
  // The page lists every client of the organization, including those other specs seeded with random names and a next
  // post built from the clock, so the rewrite ignores the server's times and sets them by row position to keep the picture the same every run.
  await rewrite(/\/all-clients(\?[^/]*)?$/, (_, rows) => {
    for (const [index, row] of rows.entries()) {
      row.name = `Client ${String(index + 1).padStart(2, "0")}`;
      row.next_post_at = index === 0 ? FIXED_FUTURE : null;
      row.last_result_at = null;
    }
  });
  await rewrite(/\/api\/auth\/sessions$/, (_, rows) => {
    for (const row of rows) row.createdAt = FIXED_PAST;
  });
  await rewrite(/\/api\/v1\/admin\/queue$/, (body) => {
    const workers = ((body.data as Json | undefined)?.workers ?? body.workers) as Json[] | undefined;
    for (const [index, worker] of (workers ?? []).entries()) {
      worker.worker_id = `00000000-0000-4000-8000-00000000000${index}`;
      worker.seen_at = FIXED_PAST;
      worker.stale = false;
    }
  });
  // The running version moves with every release, so the baselines are always taken against this one.
  await rewrite(/\/api\/v1\/admin\/system$/, (body) => {
    const system = (body.data as Json | undefined) ?? body;
    system.version = FIXED_VERSION;
  });
}

export function masksFor(page: Page, screenId: string, signedIn: boolean): Locator[] {
  const selectors = [...(signedIn ? TOP_BAR : []), ...(VOLATILE[screenId] ?? [])];
  return selectors.map((selector) => page.locator(selector));
}
