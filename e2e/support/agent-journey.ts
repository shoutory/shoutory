// What the agent journey does on the screens and through the agent's client: the person answering the consent screen,
// the agent's policy, a tool call, and waiting for a post to reach an outcome.
import { expect, type Page } from "@playwright/test";
import type { Agent, Person, ToolAnswer } from "./agent";
import { loadFounder } from "./journey";
import { CONNECTORS, TICK_WAIT_MS } from "./publishing";
import { type Locale, message, setPreferences } from "./screens";
import { answerStepUpIfAsked } from "./step-up";

export interface World {
  readonly workspace: string;
  readonly channel: string;
  readonly secret: string;
  readonly agent: Agent;
}

export async function openWorld(page: Page, agent: Agent): Promise<World> {
  const founder = await loadFounder();
  const workspace = founder.workspace.id;
  await setPreferences(page, "en", "light");
  const channel = await CONNECTORS.mastodon(page, workspace);
  return { workspace, channel, secret: founder.secret, agent };
}

/** Both languages of one screen: it shows what it is for, and reads in its own direction. */
export async function inBothLanguages(page: Page, path: string, shows: string): Promise<void> {
  for (const locale of ["ar", "en"] as const) {
    await setPreferences(page, locale, "light");
    await page.goto(path);
    await expect(page.getByTestId(shows).first()).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("dir", locale === "ar" ? "rtl" : "ltr");
  }
}

/** The person at the consent screen, giving this one workspace; `decide` ticks the box for deciding approvals. */
export function person(
  page: Page,
  world: World,
  locale: Locale,
  answer: "allow" | "decide" | "deny" = "allow",
): Person {
  return async (url) => {
    await setPreferences(page, locale, "light");
    await page.goto(url);
    const allow = page.getByTestId("consent-allow");
    await expect(allow).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("dir", locale === "ar" ? "rtl" : "ltr");
    const workspace = page.getByTestId(`consent-workspace-${world.workspace}`);
    if ((await workspace.count()) > 0 && !(await workspace.getByRole("checkbox").isChecked())) {
      await workspace.click();
    }
    if (answer === "decide") await page.getByTestId("consent-decide-box").click();
    const back = page.waitForURL((at) => at.hostname === "127.0.0.1");
    await page.getByTestId(answer === "deny" ? "consent-deny" : "consent-allow").click();
    await answerStepUpIfAsked(page, world.secret, async () => new URL(page.url()).hostname === "127.0.0.1");
    await back;
  };
}

/** The agent's policy as an Owner sets it on the Agents screen; unchanged values save nothing. */
export async function setPolicy(
  page: Page,
  world: World,
  wanted: { supervised: boolean; cap: number },
  locale: Locale = "en",
): Promise<void> {
  await setPreferences(page, locale, "light");
  await page.goto(`/w/${world.workspace}/settings/agents`);
  const card = page.getByTestId("agent-policy").filter({ hasText: "Journey assistant" });
  const toggle = card.getByRole("switch");
  const cap = card.getByTestId("agent-cap");
  await expect(toggle).toBeAttached();
  if ((await toggle.isChecked()) === wanted.supervised && (await cap.inputValue()) === String(wanted.cap)) {
    return;
  }
  if ((await toggle.isChecked()) !== wanted.supervised) {
    await card.getByText(message("agents.policy.needsapproval.label", locale)).click();
  }
  await cap.fill(String(wanted.cap));
  await card.getByTestId("agent-save").click();
  const confirm = page.getByRole("button", { name: message("agents.policy.confirm", locale) });
  await confirm.click();
  await answerStepUpIfAsked(page, world.secret, async () => !(await confirm.isVisible()));
  const mode = wanted.supervised ? "supervised" : "bounded";
  await expect(card.getByTestId("agent-mode")).toHaveAttribute("data-mode", mode);
}

export type Fields = Record<string, unknown>;

/** One tool call that must be answered, with what the tool said. */
export async function tool(world: World, asked: Person, name: string, args: Fields): Promise<Fields> {
  const answer = await world.agent.call(name, { workspace_id: world.workspace, ...args }, asked);
  expect(answer.error, name).toBeUndefined();
  const said = answer.value as ToolAnswer;
  expect(said.isError ?? false, `${name}: ${said.content[0]?.text}`).toBe(false);
  return said.structuredContent as Fields;
}

// The tools read a wall time to the minute, so this is up to a minute less than `ahead`: by default between ten
// seconds and a little over a minute ahead.
export const soon = (ahead = 70_000) => new Date(Date.now() + ahead).toISOString().slice(0, 16);

/** A draft and its time, as an agent makes one; `key` tells the two writes apart from every other. */
export async function schedulePost(
  world: World,
  asked: Person,
  key: string,
  text: string,
  more: { draft?: Fields; time?: Fields } = {},
): Promise<Fields> {
  const draft = { idempotency_key: `${key}-draft`, channel_ids: [world.channel], text, ...more.draft };
  const made = await tool(world, asked, "create_draft", draft);
  const time = { idempotency_key: `${key}-time`, post_id: made.post_id, at: soon(), timezone: "UTC" };
  return tool(world, asked, "schedule_post", { ...time, ...more.time });
}

export async function reaches(world: World, asked: Person, post: unknown, outcome: string): Promise<Fields> {
  let last: Fields = {};
  await expect
    .poll(
      async () => {
        last = await tool(world, asked, "get_post_status", { post_id: post });
        return last.outcome;
      },
      { timeout: TICK_WAIT_MS, intervals: [3_000] },
    )
    .toBe(outcome);
  return last;
}
