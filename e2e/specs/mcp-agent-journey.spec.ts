import { expect, type Page, test } from "@playwright/test";
import { type Agent, startAgent } from "../support/agent";
import {
  type Fields,
  inBothLanguages,
  openWorld,
  person,
  reaches,
  schedulePost,
  setPolicy,
  soon,
  tool,
  type World,
} from "../support/agent-journey";
import { memberId } from "../support/approval";
import {
  holdStatusAfter,
  receivedEvents,
  refuseStatus,
  release,
  seen,
  trustWebhookSecret,
} from "../support/control";
import { createMember, loadFounder } from "../support/journey";
import { TICK_WAIT_MS } from "../support/publishing";
import { setPreferences } from "../support/screens";
import { APP_ORIGIN } from "../support/stack";
import { answerStepUpIfAsked } from "../support/step-up";

// An agent on the production image, through the official client in a process of its own: a person lets it in on the
// consent screen, and everything after goes through `/mcp`, the screens a person uses and the sample webhook receiver.
test.describe.configure({ mode: "serial" });

const ADDRESS = "https://receiver.test/agent";
const WEB_CLIENT = { origin: APP_ORIGIN, "x-shoutory-client": "web" };
const DEFAULT_CAP = 3;
const AMPLE_CAP = 100;
const TOOL_NAMES = [
  "create_draft",
  "create_posts",
  "create_upload_link",
  "decide_approval",
  "delete_webhook",
  "fetch",
  "find_media",
  "get_post_status",
  "get_workspace_context",
  "list_channels",
  "list_posts",
  "list_webhooks",
  "resume_post_parts",
  "save_webhook",
  "schedule_post",
  "search",
  "test_webhook",
  "unschedule_post",
  "update_post",
  "validate_post",
];

// One client for the file: it keeps its tokens, as an installed app does between a person's requests.
let agent: Agent | undefined;
let made: Promise<World> | undefined;

async function connectedWorld(page: Page, locale: "en" | "ar" = "en"): Promise<World> {
  made ??= (async () => {
    agent = startAgent();
    const world = await openWorld(page, agent);
    const answer = await agent.connect(person(page, world, locale));
    expect(answer.error).toBeUndefined();
    return world;
  })();
  return made;
}

test.afterAll(() => agent?.stop());

const storedWith = async (words: string) =>
  (await seen()).mastodon.stored.filter((one) => one.text.includes(words)).length;

// A post of the same minute that is on the network shows that the server has passed that minute, so what is held for
// it has had its chance to go out too. The limit is the time still ahead and then the worker's tick.
async function goneOut(words: string, ahead: number): Promise<void> {
  await expect.poll(() => storedWith(words), { timeout: ahead + TICK_WAIT_MS, intervals: [3_000] }).toBe(1);
}

async function addEndpoint(page: Page, world: World): Promise<void> {
  await setPreferences(page, "en", "light");
  await page.goto(`/w/${world.workspace}/settings/webhooks`);
  await page.getByTestId("webhook-new").click();
  await page.getByTestId("webhook-url").fill(ADDRESS);
  await page.getByTestId("webhook-select-all").click();
  await page.getByTestId("webhook-save").click();
  const secret = page.getByTestId("webhook-secret");
  await answerStepUpIfAsked(page, world.secret, () => secret.isVisible());
  await trustWebhookSecret((await secret.textContent()) ?? "");
  await page.getByTestId("webhook-stored").click();
  await page.getByTestId("webhook-secret-done").click();
}

async function removeEndpoint(page: Page, world: World): Promise<void> {
  await setPreferences(page, "en", "light");
  await page.goto(`/w/${world.workspace}/settings/webhooks`);
  const row = page.getByTestId("webhook-row").filter({ hasText: ADDRESS });
  await row.getByTestId("webhook-delete").click();
  await page.getByRole("dialog").getByTestId("confirm-run").click();
  await expect(row).toHaveCount(0);
}

// The receiver keeps only what it verified with the endpoint's secret.
async function signedEventArrives(post: unknown): Promise<void> {
  await expect
    .poll(
      async () =>
        (await receivedEvents()).filter(
          (event) => event.type === "operation.published" && (event.data as Fields).post_id === post,
        ).length,
      { timeout: TICK_WAIT_MS, intervals: [3_000] },
    )
    .toBe(1);
}

async function approveOnScreen(page: Page, world: World, post: unknown): Promise<void> {
  const asked = person(page, world, "en");
  const status = await tool(world, asked, "get_post_status", { post_id: post });
  const request = (status.approval_request as { id: string }).id;
  const path = `/w/${world.workspace}/approvals/${request}`;
  await inBothLanguages(page, path, "approval-request");
  await page.getByTestId("approval-approve").click();
  await expect(page.getByTestId("approval-said")).toBeVisible();
}

test("a person lets an agent in, and what it schedules goes out by itself with a signed webhook, waits for the person while the agent needs approval, and goes out by itself again once widened", async ({
  page,
}) => {
  test.setTimeout(TICK_WAIT_MS * 5);
  const world = await connectedWorld(page, "ar");
  const asked = person(page, world, "en");
  await addEndpoint(page, world);
  const tag = `agent-one-${Date.now()}`;

  const first = await schedulePost(world, asked, `${tag}-a`, `${tag} alone`);
  expect(first.outcome).toBe("scheduled");
  expect(first.daily_post_cap).toBe(DEFAULT_CAP);
  await reaches(world, asked, first.post_id, "published");
  await signedEventArrives(first.post_id);
  await page.goto(`/w/${world.workspace}/settings/webhooks`);
  await page.getByTestId("webhook-row").filter({ hasText: ADDRESS }).getByTestId("webhook-log").click();
  await page.waitForURL(/\/settings\/webhooks\/[0-9a-f-]{36}$/);
  await inBothLanguages(page, new URL(page.url()).pathname, "delivery-row");

  await setPolicy(page, world, { supervised: true, cap: DEFAULT_CAP }, "ar");
  // Far enough ahead to widen the policy and schedule a second post for the same minute.
  const ahead = 150_000;
  const time = { at: soon(ahead) };
  const held = await schedulePost(world, asked, `${tag}-b`, `${tag} approved`, { time });
  expect(held.outcome).toBe("waiting_for_approval");

  // Widening leaves what already waits waiting.
  await setPolicy(page, world, { supervised: false, cap: DEFAULT_CAP });
  const third = await schedulePost(world, asked, `${tag}-c`, `${tag} widened`, { time });
  expect(third.outcome).toBe("scheduled");
  await goneOut(`${tag} widened`, ahead);
  expect(await storedWith(`${tag} approved`)).toBe(0);
  await approveOnScreen(page, world, held.post_id);
  await reaches(world, asked, third.post_id, "published");
  await reaches(world, asked, held.post_id, "published");
  for (const words of ["alone", "approved", "widened"]) {
    expect(await storedWith(`${tag} ${words}`), words).toBe(1);
  }
  await removeEndpoint(page, world);
});

// What the agent has used of today's limit, from the list the Agents screen reads.
async function usedToday(page: Page, world: World): Promise<number> {
  const answer = await page.request.get(`${APP_ORIGIN}/api/v1/workspaces/${world.workspace}/agent-policies`);
  expect(answer.status()).toBe(200);
  const { data } = (await answer.json()) as { data: { name: string; posts_used_today: number }[] };
  const policy = data.find((one) => one.name === "Journey assistant");
  expect(policy).toBeDefined();
  return policy?.posts_used_today ?? 0;
}

// The meter on the Agents screen, read afresh: it shows the counter that decides what goes out.
async function meterShows(page: Page, world: World, state: "within" | "at_cap" | "over"): Promise<void> {
  await page.goto(`/w/${world.workspace}/settings/agents`);
  const card = page.getByTestId("agent-policy").filter({ hasText: "Journey assistant" });
  await expect(card.getByTestId("agent-meter")).toHaveAttribute("data-state", state);
}

const approvalPolicy = (workspace: string) => `${APP_ORIGIN}/api/v1/workspaces/${workspace}/approval-policy`;

// The founder never decides what their own agent asked for, so the policy names a second person.
async function turnPolicyOn(page: Page, world: World, approver: string): Promise<void> {
  const saved = await page.request.put(approvalPolicy(world.workspace), {
    headers: WEB_CLIENT,
    data: {
      expected_version: null,
      deletes_need_approval: true,
      // Not the agent's channel as a whole: only what it asks approval for waits, so another of its posts goes out.
      covered_origins: ["ui"],
      steps: [{ kind: "members", min_approvals: 1, approver_ids: [approver] }],
    },
  });
  expect(saved.status()).toBe(200);
}

async function turnPolicyOff(page: Page, world: World): Promise<void> {
  await setPreferences(page, "en", "light");
  await page.goto(`/w/${world.workspace}/settings/approval-policy`);
  await page.getByTestId("approval-off").click();
  await page.getByTestId("approval-off-confirm").click();
  await expect(page.getByTestId("approval-off-dialog")).toBeHidden();
}

test("the person is asked before an agent goes past its daily limit, and what the agent sends for approval under an active policy waits for an approver", async ({
  page,
  browser,
}) => {
  test.setTimeout(TICK_WAIT_MS * 3);
  const world = await connectedWorld(page);
  const asked = person(page, world, "en");
  const tag = `agent-two-${Date.now()}`;

  // Room for exactly one more post today, whatever the agent has scheduled before.
  await setPolicy(page, world, { supervised: false, cap: (await usedToday(page, world)) + 1 });
  await meterShows(page, world, "within");
  const within = await schedulePost(world, asked, `${tag}-a`, `${tag} first`);
  expect(within.outcome).toBe("scheduled");
  await meterShows(page, world, "at_cap");
  const over = await schedulePost(world, asked, `${tag}-b`, `${tag} over`);
  expect(over).toMatchObject({ outcome: "waiting_for_approval", hold_reason: "over_budget" });
  // A limit lowered under what the day already holds.
  await setPolicy(page, world, { supervised: false, cap: (await usedToday(page, world)) - 1 });
  await meterShows(page, world, "over");
  await inBothLanguages(page, `/w/${world.workspace}/notifications`, "notice");
  await expect(
    page.locator('[data-testid="notice"][data-kind="agent_budget_request"]').first(),
  ).toBeVisible();

  await setPolicy(page, world, { supervised: false, cap: AMPLE_CAP });
  const founder = await loadFounder();
  const workspace = { id: world.workspace, name: founder.workspace.name };
  const label = "agent-approver";
  const invited = { browser, inviter: page, label, workspaces: [workspace], role: "approver" };
  const { account } = await createMember(invited);
  await turnPolicyOn(page, world, await memberId(page.request, world.workspace, account.name));
  const ahead = 100_000;
  const at = soon(ahead);
  const covered = await schedulePost(world, asked, `${tag}-c`, `${tag} covered`, {
    time: { at, require_approval: true },
  });
  expect(covered.outcome).toBe("waiting_for_approval");
  const free = await schedulePost(world, asked, `${tag}-d`, `${tag} free`, { time: { at } });
  expect(free.outcome).toBe("scheduled");
  const status = await tool(world, asked, "get_post_status", { post_id: covered.post_id });
  expect(status.approval_request).toMatchObject({ kind: "publish" });
  await goneOut(`${tag} free`, ahead);
  expect(await storedWith(`${tag} covered`)).toBe(0);
  await turnPolicyOff(page, world);
  expect(await storedWith(`${tag} covered`)).toBe(0);
});

test("an agent that never heard the answer sends again, and the person gets one post", async ({ page }) => {
  test.setTimeout(TICK_WAIT_MS * 3);
  const world = await connectedWorld(page);
  const asked = person(page, world, "en");
  await setPolicy(page, world, { supervised: false, cap: AMPLE_CAP });
  const tag = `agent-three-${Date.now()}`;
  const lose = async (name: string, args: Fields) => {
    const whole = { workspace_id: world.workspace, ...args };
    const answer = await world.agent.call(name, whole, asked, true);
    expect(answer.error, name).toContain("lost on its way back");
  };

  const draft = { idempotency_key: `${tag}-draft`, channel_ids: [world.channel], text: `${tag} once` };
  await lose("create_draft", draft);
  const { post_id } = await tool(world, asked, "create_draft", draft);
  const time = { idempotency_key: `${tag}-time`, post_id, at: soon(), timezone: "UTC" };
  await lose("schedule_post", time);
  expect((await tool(world, asked, "schedule_post", time)).outcome).toBe("scheduled");

  await reaches(world, asked, post_id, "published");
  expect((await tool(world, asked, "list_posts", { q: tag })).count).toBe(1);
  expect(await storedWith(`${tag} once`)).toBe(1);
});

// Three rows: a draft, one over the network's limit and one with a time; each answers for itself.
async function rowsAndLimits(world: World, asked: ReturnType<typeof person>, tag: string): Promise<void> {
  const tooLong = `${tag} ${"x".repeat(500)}`;
  const verdict = await tool(world, asked, "validate_post", { channel_ids: [world.channel], text: tooLong });
  expect(verdict.valid).toBe(false);
  expect(verdict.channels).toMatchObject([{ channel_id: world.channel, issues: [{ code: "too_long" }] }]);
  expect((await tool(world, asked, "list_posts", { q: tag })).count).toBe(0);

  const channel_ids = [world.channel];
  const rows = [
    { channel_ids, text: `${tag} row one` },
    { channel_ids, text: tooLong },
    { channel_ids, text: `${tag} row three`, at: soon(), timezone: "UTC" },
  ];
  const answer = await tool(world, asked, "create_posts", { idempotency_key: `${tag}-rows`, rows });
  expect(answer.rows).toMatchObject([
    { outcome: "drafted" },
    { outcome: "refused", reason: "text_too_long: fix the text of this row" },
    { outcome: "scheduled" },
  ]);
}

async function editAndTakeBack(world: World, asked: ReturnType<typeof person>, tag: string): Promise<void> {
  const at = new Date(Date.now() + 3_600_000).toISOString().slice(0, 16);
  const post = await schedulePost(world, asked, `${tag}-edit`, `${tag} before`, { time: { at } });
  const { version_id } = await tool(world, asked, "get_post_status", { post_id: post.post_id });
  const edit = { idempotency_key: `${tag}-update`, post_id: post.post_id, version_id, text: `${tag} after` };
  expect((await tool(world, asked, "update_post", edit)).outcome).toBe("scheduled");
  const back = { idempotency_key: `${tag}-back`, post_id: post.post_id };
  expect((await tool(world, asked, "unschedule_post", back)).outcome).toBe("drafted");
}

// The network refuses the third post of the thread after it took the first two.
async function finishThread(world: World, asked: ReturnType<typeof person>, tag: string): Promise<void> {
  const parts = [`${tag} part one`, `${tag} part two`];
  await holdStatusAfter(2);
  const thread = await schedulePost(world, asked, `${tag}-thread`, `${tag} part zero`, { draft: { parts } });
  await expect.poll(async () => (await seen()).mastodon.held, { timeout: TICK_WAIT_MS }).toBe(1);
  await refuseStatus();
  await release();
  await reaches(world, asked, thread.post_id, "needs_a_person");
  const resume = { idempotency_key: `${tag}-resume`, post_id: thread.post_id, channel_id: world.channel };
  await tool(world, asked, "resume_post_parts", resume);
  await reaches(world, asked, thread.post_id, "published");
  for (const part of ["part zero", "part one", "part two"]) {
    expect(await storedWith(`${tag} ${part}`), part).toBe(1);
  }
}

// An agent never decides what it wrote while it needs approval; once the Owner widens it, it may.
async function decideOwnPost(page: Page, world: World, tag: string): Promise<void> {
  await setPolicy(page, world, { supervised: true, cap: AMPLE_CAP });
  const allowed = person(page, world, "en");
  const post = await schedulePost(world, allowed, `${tag}-own`, `${tag} own`);
  const status = await tool(world, allowed, "get_post_status", { post_id: post.post_id });
  const request_id = (status.approval_request as { id: string }).id;
  const decision = { workspace_id: world.workspace, request_id, decision: "approve" };
  const decide = (key: string, asked: ReturnType<typeof person>) =>
    world.agent.call("decide_approval", { ...decision, idempotency_key: `${tag}-${key}` }, asked);

  const refused = await decide("denied", person(page, world, "en", "deny"));
  expect(refused.challenges).toEqual([expect.stringContaining('scope="approvals:decide"')]);
  expect(refused.asked).toBe(1);
  expect(refused.error).toBeDefined();

  const own = await decide("supervised", person(page, world, "en", "decide"));
  expect(own.asked).toBe(1);
  expect(own.value?.content[0]?.text).toContain("self_approval_forbidden");

  await setPolicy(page, world, { supervised: false, cap: AMPLE_CAP });
  const approved = await decide("widened", allowed);
  expect(approved.asked).toBe(0);
  expect(approved.value?.structuredContent).toMatchObject({ request_state: "approved" });
}

test("an agent finds all twenty tools, learns what each row and limit refused, takes a post back, finishes a half-sent thread, and decides approvals only when the person allows it", async ({
  page,
}) => {
  test.setTimeout(TICK_WAIT_MS * 4);
  const world = await connectedWorld(page);
  const asked = person(page, world, "en");
  await setPolicy(page, world, { supervised: false, cap: AMPLE_CAP });
  const tag = `agent-four-${Date.now()}`;

  const listed = await world.agent.tools(asked);
  expect(listed.value?.tools.map((one) => one.name).sort()).toEqual(TOOL_NAMES);
  await rowsAndLimits(world, asked, tag);
  await editAndTakeBack(world, asked, tag);
  await finishThread(world, asked, tag);
  await decideOwnPost(page, world, tag);
});
