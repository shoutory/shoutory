import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { seen } from "../support/control";
import { FOUNDER_STATE, loadFounder, openClient, signInWithCode, workspaceIdOf } from "../support/journey";
import { CONNECTORS, localWhen, pickerRow, TICK_WAIT_MS, tabTo, targetWords } from "../support/publishing";
import { axeViolations } from "../support/quality";
import {
  databaseFacts,
  loseTheMachine,
  restoreTheBackup,
  secretsCheck,
  startApp,
  takeBackup,
  waitForFreshCode,
} from "../support/restore";
import { setPreferences } from "../support/screens";
import { APP_ORIGIN, composeInStack, STATE_DIR } from "../support/stack";

// A step starts or rebuilds containers and waits for their health (up to the stack's own 300 s), and one also waits
// for a post's time, so the test time is those waits and a margin, not the 30 s of a page check.
test.describe.configure({ mode: "serial", timeout: 600_000 });

const RESTORED_SESSION = `${STATE_DIR}/restored-session.json`;
const TEXT = "A post that goes out after the backup";
// Far enough ahead that the backup is taken before the post goes out.
const AHEAD_S = 150;
let postPath = "";
let channelId = "";

const WEB_CLIENT = { origin: APP_ORIGIN, "x-shoutory-client": "web" };
const DUE = ["first", "second", "third"].map((one) => `The ${one} of three posts due at once`);
// Far enough ahead that all three are scheduled before the first is due.
const DUE_AHEAD_MS = 90_000;

// The simulator is outside the lost volumes, so it remembers what was sent however the database comes back.
const sent = async () => (await seen()).mastodon.stored.filter((post) => post.text === TEXT).length;

test("a post is scheduled before the backup", async ({ browser }) => {
  const { workspace } = await loadFounder();
  const context = await browser.newContext({ storageState: FOUNDER_STATE });
  try {
    const page = await context.newPage();
    // The channel's sealed tokens are also what `secrets check` reads after the restore.
    const channel = await CONNECTORS.mastodon(page, workspace.id);
    channelId = channel;
    await page.goto(`/w/${workspace.id}/posts/new`);
    await pickerRow(page, channel).click();
    await page.getByTestId("composer-base").fill(TEXT);
    await page.getByTestId("schedule-when").fill(localWhen(AHEAD_S));
    await page.getByTestId("schedule-submit").click();
    await expect(page.getByTestId("schedule-done")).toBeVisible();
    await page.getByTestId("schedule-open").click();
    await page.waitForURL(/\/posts\/[0-9a-f-]{36}$/);
    postPath = new URL(page.url()).pathname;
    expect(await sent(), "nothing is sent before its time").toBe(0);
  } finally {
    await context.close();
  }
});

test("after a restore the app role without tenant context sees no row and holds no BYPASSRLS, and the counts of workspaces, members and forced tables equal those before the dump", async () => {
  const before = databaseFacts();
  // A comparison of empty with empty proves nothing, so the instance must hold what the restore has to bring back.
  expect(before.workspaces, "workspaces before the dump").toBeGreaterThan(0);
  expect(before.members, "members before the dump").toBeGreaterThan(0);
  expect(before.forced, "tables with row security forced before the dump").toBeGreaterThan(0);

  takeBackup();
  await expect.poll(sent, { timeout: TICK_WAIT_MS + AHEAD_S * 1000, intervals: [5000] }).toBe(1);
  const putSettingsBack = loseTheMachine();
  putSettingsBack();
  restoreTheBackup();

  const after = databaseFacts();
  expect(after.workspaces, "workspaces after the restore").toBe(before.workspaces);
  expect(after.members, "members after the restore").toBe(before.members);
  expect(after.forced, "tables with row security forced").toBe(before.forced);
  expect(after.enabledNotForced, "tables with row security enabled but not forced").toBe(0);
  expect(after.bypassRls, "the app role bypasses row security").toBe(false);
  expect(after.visibleRows, "rows the app role sees without a tenant").toBe(0);
});

test("secrets check exits 0 with the saved key ring and 1 with `not loaded: k1` when the ring lacks the saved key id", () => {
  const saved = secretsCheck("saved");
  expect(saved.status, saved.stderr).toBe(0);
  const lacking = secretsCheck("without-the-saved-id");
  expect(lacking.status).toBe(1);
  expect(lacking.stderr).toContain("not loaded: k1");
});

test("restore drill: the founder signs in with password and code after dump, volume loss and restore, sees the workspace and the accepted member, and sign-up stays closed", async ({
  browser,
}) => {
  const { account, secret, workspace, member } = await loadFounder();
  startApp();
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  try {
    const page = await context.newPage();
    await waitForFreshCode();
    await signInWithCode(page, account, secret);
    await context.storageState({ path: RESTORED_SESSION });
    await openClient(page, workspace.name);
    await expect(page.getByTestId("workspace-name")).toHaveText(workspace.name);
    expect(workspaceIdOf(page.url())).toBe(workspace.id);
    await page.goto(`/w/${workspace.id}/settings/members`);
    await expect(page.locator("tr", { hasText: member.name })).toBeVisible();

    await page.context().clearCookies();
    await page.goto("/sign-up");
    await expect(page.getByText(/invitation-only/)).toBeVisible();
  } finally {
    await context.close();
  }
});

async function cleanInBothLanguages(context: BrowserContext, path: string, ready: string): Promise<void> {
  for (const locale of ["en", "ar"] as const) {
    const page = await context.newPage();
    await setPreferences(page, locale, "light");
    await page.goto(path);
    await expect(page.getByTestId(ready).first()).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("lang", locale);
    expect(await axeViolations(page), `${path} in ${locale}`).toEqual([]);
    await page.close();
  }
}

async function press(page: Page, id: string): Promise<void> {
  await expect(page.getByTestId(id)).toBeVisible();
  await tabTo(page, id, 80);
  await page.keyboard.press("Enter");
}

async function startPostingAgain(context: BrowserContext, workspace: string): Promise<void> {
  const page = await context.newPage();
  await setPreferences(page, "en", "light");
  await page.goto(`/w/${workspace}`);
  await press(page, "restore-banner-link");
  await expect(page.getByTestId("restore-post").filter({ hasText: TEXT })).toBeVisible();
  await cleanInBothLanguages(context, `/w/${workspace}/restore-hold`, "restore-post");
  await press(page, "restore-confirm");
  await expect(page.getByTestId("restore-started")).toBeVisible();
  await page.close();
}

test("the restored workspace says so and posts again once someone confirms, and the post that went out stays held until it is answered", async ({
  browser,
}) => {
  const { workspace } = await loadFounder();
  const context = await browser.newContext({ storageState: RESTORED_SESSION });
  try {
    await startPostingAgain(context, workspace.id);
    await cleanInBothLanguages(context, postPath, "restore-posted");

    const page = await context.newPage();
    await setPreferences(page, "en", "light");
    await page.goto(postPath);
    await page.getByTestId("post-target").first().waitFor();
    expect(await targetWords(page), "still held after the confirm").toEqual(["held_restore"]);
    await press(page, "restore-posted");
    await expect.poll(() => targetWords(page)).toEqual(["published"]);
    expect(await sent(), "the post was not sent a second time").toBe(1);
  } finally {
    await context.close();
  }
});

// The workers the Monitoring page reads as still reporting.
async function runningWorkers(page: Page): Promise<number> {
  const answer = await page.request.get(`${APP_ORIGIN}/api/v1/admin/monitoring`);
  expect(answer.status()).toBe(200);
  const { data } = (await answer.json()) as {
    data: { copies: { list: { role: string; state: string }[] } };
  };
  return data.copies.list.filter((one) => one.role === "worker" && one.state === "running").length;
}

// A post with a time, in the API's own two steps; it answers the post's address.
async function scheduled(page: Page, workspace: string, text: string, localDue: string): Promise<string> {
  const posts = `${APP_ORIGIN}/api/v1/workspaces/${workspace}/posts`;
  const headers = () => ({ ...WEB_CLIENT, "idempotency-key": randomUUID() });
  const variant = { channel_id: channelId, locale: null, post_type: "text", text };
  const draft = { variants: [{ ...variant, parts: [], settings: {}, media: [] }] };
  const made = await page.request.post(posts, { headers: headers(), data: { draft } });
  expect(made.status()).toBe(201);
  const { data } = (await made.json()) as { data: { id: string; version_id: string } };
  const time = { local_due: localDue, due_tz: "UTC" };
  // A schedule by a session names the version it read, as the app does.
  const read = { ...headers(), "if-match": `"${data.version_id}"` };
  const planned = await page.request.post(`${posts}/${data.id}/schedule`, { headers: read, data: time });
  expect(planned.ok()).toBe(true);
  return `${posts}/${data.id}`;
}

const stateOf = async (page: Page, post: string) =>
  ((await (await page.request.get(post)).json()) as { data: { state: string } }).data.state;

// Three posts of one minute, so that both workers have work at the same moment; the simulator counts what arrived.
async function dueAtOnceGoOutOnce(page: Page, workspace: string): Promise<void> {
  const localDue = new Date(Date.now() + DUE_AHEAD_MS).toISOString().slice(0, 16);
  const made: string[] = [];
  for (const text of DUE) made.push(await scheduled(page, workspace, text, localDue));
  for (const post of made) {
    const wait = { timeout: DUE_AHEAD_MS + TICK_WAIT_MS, intervals: [3_000] };
    await expect.poll(() => stateOf(page, post), wait).toBe("published");
  }
  const stored = (await seen()).mastodon.stored;
  expect(DUE.map((text) => stored.filter((post) => post.text === text).length)).toEqual([1, 1, 1]);
}

// The drill's run is the one that may run compose itself, so the workers are tried on its stack, last.
test("SHOUTORY_WORKERS=2 starts two workers, from the environment and from docker/.env, both alive and on the Monitoring page, and each post due at once goes out once", async ({
  browser,
}) => {
  const { workspace } = await loadFounder();
  // The app and the workers by name, as `startApp` does: a simulators container made anew forgets the tokens it issued.
  const up = ["up", "--detach", "--wait", "--wait-timeout", "300", "shoutory", "worker"];
  const simulators = () => composeInStack(["ps", "--quiet", "simulators"]).stdout.trim();
  const before = simulators();
  expect(before).not.toBe("");
  composeInStack(up, false, { SHOUTORY_WORKERS: "2" });
  // Then from `docker/.env` alone, where an operator keeps the number. A file that is there already is not ours.
  const kept = fileURLToPath(new URL("../../docker/.env", import.meta.url));
  writeFileSync(kept, "SHOUTORY_WORKERS=2\n", { flag: "wx" });
  try {
    composeInStack(up);
    const running = composeInStack(["ps", "--quiet", "worker"]).stdout.trim().split("\n");
    expect(running).toHaveLength(2);
  } finally {
    rmSync(kept);
  }
  // The same container, so what a post is refused for below is the product's doing.
  expect(simulators()).toBe(before);

  const context = await browser.newContext({ storageState: RESTORED_SESSION });
  try {
    const page = await context.newPage();
    await setPreferences(page, "en", "light");
    await page.goto("/admin/monitoring");
    // A capital W: the app's own row reads "API and worker".
    const rows = page.getByTestId("servers-scroll").locator("tbody tr", { hasText: /Worker ·/ });
    await expect(rows).toHaveCount(2);
    await expect.poll(() => runningWorkers(page)).toBe(2);
    await dueAtOnceGoOutOnce(page, workspace.id);
  } finally {
    await context.close();
  }
});
