import { expect, type Page } from "@playwright/test";
import { simulators } from "../fixtures/simulators";
import { MASTODON_HOST } from "../fixtures/simulators-plan";
import { leaksIn } from "./canary";
import { say, seen } from "./control";

// The first `publish` waits for the worker's 30 s tick at most, and a read-back follows it.
export const TICK_WAIT_MS = 120_000;

const field = (page: Page, id: string) => page.getByTestId(id);

async function openWizard(page: Page, workspace: string): Promise<void> {
  await page.goto(`/w/${workspace}/channels`);
  await field(page, "hub-add").click();
  await expect(field(page, "wizard-state")).toBeVisible();
}

const tileOf = (page: Page, provider: string) =>
  page.locator(`[data-testid="provider-tile"][data-provider-id="${provider}"] [data-testid="tile-start"]`);

async function connected(page: Page): Promise<string> {
  await page.waitForURL(/\/connect\/result\?/);
  await expect(field(page, "connect-outcome")).toHaveAttribute("data-outcome", "connected");
  return new URL(page.url()).searchParams.get("channel") ?? "";
}

export type Provider = "telegram" | "discord" | "mastodon" | "bluesky";

/** Each provider through the wizard, the way a person does it; the simulators answer for the provider's side. */
export const CONNECTORS: Record<Provider, (page: Page, workspace: string) => Promise<string>> = {
  async mastodon(page, workspace) {
    await openWizard(page, workspace);
    await tileOf(page, "mastodon").click();
    await field(page, "host-field").fill(MASTODON_HOST);
    await field(page, "host-continue").click();
    return connected(page);
  },
  async bluesky(page, workspace) {
    await openWizard(page, workspace);
    await tileOf(page, "bluesky").click();
    await field(page, "hint-field").fill("alice.example");
    await field(page, "hint-continue").click();
    return connected(page);
  },
  async discord(page, workspace) {
    await openWizard(page, workspace);
    await tileOf(page, "discord").click();
    await field(page, "secret-field").fill(simulators().discordWebhook);
    await field(page, "secret-continue").click();
    return connected(page);
  },
  telegram: (page, workspace) => connectTelegram(page, workspace, simulators().telegramTokens.journey),
};

/** Connects the Telegram channel with the given bot token; one bot serves one workspace at a time. */
export async function connectTelegram(page: Page, workspace: string, token: string): Promise<string> {
  await openWizard(page, workspace);
  await tileOf(page, "telegram").click();
  await field(page, "secret-field").fill(token);
  await field(page, "secret-continue").click();
  const word = (await field(page, "challenge-word").textContent())?.trim() ?? "";
  await say({ id: -1001234, type: "channel", title: "Journey channel" }, `/connect ${word}`);
  await expect(field(page, "challenge-status")).toHaveAttribute("data-state", "matched", {
    timeout: 30_000,
  });
  await field(page, "challenge-complete").click();
  return connected(page);
}

export const ALL_PROVIDERS = Object.keys(CONNECTORS) as Provider[];

/** The `code` and `state` of every provider callback the page is sent to, by provider, for the secret scan. */
export function watchCallbacks(page: Page, into: Record<string, string>): void {
  page.on("request", (seen) => {
    const url = new URL(seen.url());
    const provider = /\/connect\/([a-z]+)\/callback$/.exec(url.pathname)?.[1];
    if (!provider) return;
    for (const name of ["code", "state"]) {
      const value = url.searchParams.get(name);
      if (value) into[`${provider} ${name}`] = value;
    }
  });
}

/** The body of every `/api/v1` answer the page gets that is an error, kept to be searched for the run's secrets. */
export function watchErrors(page: Page, into: string[]): void {
  page.on("response", (answer) => {
    if (answer.status() < 400 || !new URL(answer.url()).pathname.startsWith("/api/v1/")) return;
    answer
      .text()
      .then((body) => {
        if (body) into.push(body);
      })
      // The browser drops a body when the page navigates away before it is read; that answer is not scanned.
      .catch(() => undefined);
  });
}

/** The secrets the simulators hold for this run: the tokens they issued, revoked ones included. */
export async function runSecrets(): Promise<Record<string, string>> {
  const facts = simulators();
  const issued = (await seen()).mastodon.issued;
  return {
    ...Object.fromEntries(issued.map((token, index) => [`mastodon access token ${index + 1}`, token])),
    ...Object.fromEntries(
      Object.entries(facts.telegramTokens).map(([name, token]) => [`telegram ${name} token`, token]),
    ),
    "discord webhook token": facts.discordWebhook.split("/").at(-1) ?? "",
    "bluesky access token": facts.blueskyTokens.accessToken,
    "bluesky refresh token": facts.blueskyTokens.refreshToken,
  };
}

/** Each secret found in an error body, by the name of the secret and the form it was found in. */
export async function errorLeaks(bodies: readonly string[], more: Record<string, string> = {}) {
  const canaries = { ...(await runSecrets()), ...more };
  return bodies.flatMap((body) => leaksIn(body, canaries));
}

export const pickerRow = (page: Page, channel: string) =>
  field(page, "picker-channel").filter({ has: page.locator(`input[value="${channel}"]`) });

/** Writes one post and presses Publish now; every channel when `only` is empty, else the channels by id. */
export async function publishNow(
  page: Page,
  workspace: string,
  text: string,
  only: readonly string[] = [],
): Promise<string> {
  await page.goto(`/w/${workspace}/posts/new`);
  if (only.length === 0) await field(page, "picker-all").click();
  for (const channel of only) await pickerRow(page, channel).click();
  await field(page, "composer-base").fill(text);
  await field(page, "publish-now").click();
  await expect(field(page, "publish-sent")).toBeVisible();
  await field(page, "publish-open").click();
  await page.waitForURL(/\/posts\/[0-9a-f-]{36}$/);
  return page.url();
}

/** The local date and time `ahead` seconds from now, as the schedule field takes it (whole minutes). */
export function localWhen(ahead: number, now = new Date()): string {
  const at = new Date(now.getTime() + ahead * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  const day = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
  return `${day}T${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/**
 * The keyboard only: Tab to a test id, a bounded number of presses. The id may sit on the focused element or on its nearest
 * ancestor that has one, as a checkbox's test id sits on its label while the focus is on the input inside.
 */
export async function tabTo(page: Page, id: string, limit = 60): Promise<void> {
  for (let presses = 0; presses <= limit; presses += 1) {
    const active = await page.evaluate(
      () => document.activeElement?.closest("[data-testid]")?.getAttribute("data-testid") ?? null,
    );
    if (active === id) return;
    await page.keyboard.press("Tab");
  }
  throw new Error(`${id} is not reachable by Tab within ${limit} presses`);
}

export const targetWords = (page: Page): Promise<string[]> =>
  field(page, "post-target").evaluateAll((rows) => rows.map((row) => row.getAttribute("data-word") ?? ""));
