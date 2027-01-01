import { randomUUID } from "node:crypto";
import { type Browser, expect, type Page, test } from "@playwright/test";
import { asMember, signedIn } from "../support/approval";
import {
  createClient,
  createMember,
  FOUNDER_STATE,
  loadFounder,
  loadMember,
  signIn,
} from "../support/journey";
import { axeViolations, inPage, openScreen, refreshStepUp } from "../support/quality";
import {
  CALENDAR_DATE,
  CALENDAR_ITEMS,
  expectNoPolicyViolation,
  fulfilBoard,
  fulfilQueues,
  fulfilRecurring,
  message,
  QUEUE_ANSWER,
  RULE_ANSWER,
  SCREENS,
  setPreferences,
} from "../support/screens";
import { plantedFlags } from "../support/stack";
import { nextTotp } from "../support/totp";

function gate(): { held: Promise<void>; release: () => void } {
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { held, release };
}

test("the loading status stays quiet for 300 ms, then says loading, and offers a retry after 10 s", async ({
  page,
}) => {
  const { workspace } = await loadFounder();
  const { held, release } = gate();
  await page.route("**/api/auth/get-session", async (route) => {
    await held;
    await route.continue();
  });
  // Time stands still until the test moves it, so the 300 ms and the 10 s are exact.
  const start = Date.now();
  await page.clock.install({ time: start });
  await page.clock.pauseAt(start + 1_000);
  await page.goto(`/w/${workspace.id}`, { waitUntil: "commit" });
  const status = page.locator('[role="status"][aria-busy="true"]');
  const blocks = status.locator('[aria-hidden="true"]');
  await expect(status).toBeAttached();
  await expect(blocks).toHaveCount(0);
  await page.clock.fastForward(299);
  await expect(status).toHaveText("");
  await expect(blocks).toHaveCount(0);
  await page.clock.fastForward(1);
  await expect(status).not.toHaveText("");
  await expect(blocks.first()).toBeAttached();
  await page.clock.fastForward(9_700);
  await expect(status.locator("button")).toBeVisible();
  release();
  await expect(page.getByTestId("workspace-name")).toBeVisible();
});

test("a flag switch shows busy and keeps its value until the server answers, and switching back undoes it", async ({
  page,
}) => {
  const { secret } = await loadFounder();
  const key = plantedFlags().defaultOn.key;
  const row = page.getByTestId(`flag-${key}`);
  const select = page.getByTestId(`override-${key}`);
  await page.goto("/admin/flags");
  await refreshStepUp(page, secret);
  const { held, release } = gate();
  await page.route(`**/api/v1/admin/flags/${key}/override`, async (route) => {
    await held;
    await route.continue();
  });
  try {
    await expect(row).toHaveAttribute("data-state", "on");
    await select.click();
    await page.getByTestId(`override-${key}-off`).click();
    await expect(select).toHaveAttribute("aria-disabled", "true");
    await expect(row).toHaveAttribute("data-state", "on");
    release();
    await expect(row).toHaveAttribute("data-state", "off");
    await expect(select).not.toHaveAttribute("aria-disabled", "true");

    // The change is reversible by the same control, which is why it asks no question first.
    await select.click();
    await page.getByTestId(`override-${key}-default`).click();
    await expect(row).toHaveAttribute("data-state", "on");
  } finally {
    // A failed run leaves no override on the instance for the specs after it.
    release();
    await page.unroute(`**/api/v1/admin/flags/${key}/override`);
    const status = await page.evaluate(async (path) => {
      const answer = await fetch(path, {
        method: "PUT",
        headers: { "content-type": "application/json", "X-Shoutory-Client": "web" },
        body: JSON.stringify({ on: null }),
      });
      return answer.status;
    }, `/api/v1/admin/flags/${key}/override`);
    expect(status, "the override is cleared").toBe(200);
  }
});

// A guarded page: an open dialog makes React Aria lock the page's scroll with an injected style, and the content
// policy must allow it.
test("removing a member names the member and what ends first, and Cancel leaves the member", async ({
  browser,
}) => {
  const { workspace } = await loadFounder();
  const target = loadMember("keyboard").account;
  await inPage(browser, { audience: "founder", locale: "en", theme: "light" }, async (page) => {
    await page.goto(`/w/${workspace.id}/settings/members`);
    const row = page.locator("tr", { hasText: target.name });
    await row.getByTestId("member-remove").click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText(target.name);
    await expect(dialog).toContainText(message("members.remove_body", "en"));
    await dialog.getByTestId("confirm-cancel").click();
    await expect(dialog).toBeHidden();
    await expect(row).toBeVisible();
  });
});

// The invitations load beside the members, not after them, so reading the members again leaves the open invite
// dialog, its typed address and its focus where they were.
test("a retry of the members list keeps the invite dialog, its typed address and its focus", async ({
  browser,
}) => {
  const { workspace } = await loadFounder();
  const address = "typed-before-retry@example.test";
  await inPage(browser, { audience: "founder", locale: "en", theme: "light" }, async (page) => {
    let refused = false;
    await page.route(/\/members\?limit=100/, (route) => {
      if (refused) return route.continue();
      refused = true;
      return route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "unavailable", message: "held", requestId: "e2e-retry" } }),
      });
    });
    await page.goto(`/w/${workspace.id}/settings/members`);
    const retry = page.locator("main button", { hasText: "Retry" });
    await expect(retry).toBeVisible();
    await page.getByTestId("invite-open").click();
    const input = page.getByTestId("invite-email");
    await input.fill(address);
    // The dialog covers the page, so the retry is pressed in the page itself.
    await retry.evaluate((button) => (button as HTMLButtonElement).click());
    await expect(page.getByTestId("members-scroll")).toBeAttached();
    await expect(input).toHaveValue(address);
    await expect(input).toBeFocused();
  });
});

// A person who is only a member of one workspace has no organization in the app's lists, yet the workspace's own type
// opens its members page for them; a workspace the person cannot see answers as unknown.
test("a workspace-only member opens its members page and a stranger gets the not-found page", async ({
  browser,
  page,
}) => {
  const { workspace, member } = await loadFounder();
  await page.goto(`/w/${randomUUID()}/settings/members`);
  await expect(page.getByTestId("not-found")).toBeVisible();

  await inPage(browser, { audience: "signed-out", locale: "en", theme: "light" }, async (viewer) => {
    await signIn(viewer, member);
    await viewer.goto(`/w/${workspace.id}/settings/members`);
    await viewer.waitForLoadState("networkidle");
    await expectNoPolicyViolation(viewer);
    await expect(viewer.locator("main h1")).toBeVisible();
    await expect(viewer.getByTestId("not-found")).toHaveCount(0);
  });
});

const switchRow = (page: Page, name: string) => page.locator("tr", { hasText: name });

// The line about a missing policy is answered here, so no other spec's policy decides it.
async function flipSwitch(page: Page, workspace: string, name: string, to: boolean): Promise<void> {
  await page.route(/\/approval-policy$/, (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ data: { policy: null, approval_required: false } }),
    }),
  );
  await page.goto(`/w/${workspace}/settings/members`);
  await expect(page.getByTestId("member-approval-nopolicy")).toBeVisible();
  const control = switchRow(page, name).getByRole("switch");
  await expect(control).toBeChecked({ checked: !to });
  await switchRow(page, name).getByTestId("member-approval").locator("label").click();
  await expect(control).toBeChecked({ checked: to });
}

// A phone with a touch screen: the switch is a 44 px target that keeps its width, and says so offline and on error.
async function checkOnPhone(browser: Browser, workspace: string, name: string): Promise<void> {
  const touch = await browser.newContext({
    storageState: FOUNDER_STATE,
    hasTouch: true,
    isMobile: true,
    viewport: { width: 390, height: 844 },
  });
  try {
    const phone = await touch.newPage();
    await setPreferences(phone, "en", "light");
    await phone.goto(`/w/${workspace}/settings/members`);
    const press = switchRow(phone, name).getByTestId("member-approval").locator("label");
    const label = await press.boundingBox();
    expect(label?.height).toBeGreaterThanOrEqual(44);
    expect(label?.width).toBeGreaterThanOrEqual(44);
    expect((await press.locator("> span").nth(1).boundingBox())?.width).toBe(44);
    await touch.setOffline(true);
    await expect(switchRow(phone, name).getByRole("switch")).toHaveAttribute("aria-disabled", "true");
    await expect(phone.getByTestId("member-approval-offline")).toHaveText(message("auth.offline", "en"));
    await touch.setOffline(false);
    await phone.route(/\/members\?limit=100/, (route) =>
      route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "unavailable", message: "held", requestId: "e2e-members" } }),
      }),
    );
    await phone.reload();
    await expect(phone.locator("main button", { hasText: "Retry" })).toBeVisible();
  } finally {
    await touch.close();
  }
}

test("members screen: an Owner and an Admin see and flip the approval switch, an Editor does not see it", async ({
  browser,
  page,
}) => {
  test.setTimeout(180_000);
  const { workspace } = await loadFounder();
  const join = async (role: "admin" | "editor") => {
    const label = `members-${role}`;
    const made = await createMember({ browser, inviter: page, label, workspaces: [workspace], role });
    return signedIn(browser, { ...made, label });
  };
  const admin = await join("admin");
  const editor = await join("editor");
  const { name } = editor.account;
  await flipSwitch(page, workspace.id, name, true);
  await asMember(browser, admin, (on) => flipSwitch(on, workspace.id, name, false));
  await asMember(browser, editor, async (on) => {
    await on.goto(`/w/${workspace.id}/settings/members`);
    // Without the right to manage the workspace there is no member list, only the line that says so.
    await expect(on.getByText(message("members.need_admin", "en"))).toBeVisible();
    await expect(on.getByRole("switch")).toHaveCount(0);
  });
  await checkOnPhone(browser, workspace.id, name);
});

interface Target {
  html: string;
  width: number;
  height: number;
  hidden: boolean;
  inline: boolean;
}

const targets = (page: Page): Promise<Target[]> =>
  page.evaluate(() => {
    const SELECTOR = 'button, input:not([type="hidden"]), select, textarea, [role="combobox"], a[href]';
    return [...document.querySelectorAll(SELECTOR)].map((element) => {
      // A radio button or checkbox is pressed through the label that holds it.
      const pressed = element.matches('input[type="radio"], input[type="checkbox"]')
        ? (element.closest("label") ?? element)
        : element;
      const box = pressed.getBoundingClientRect();
      const text = (element.textContent ?? "").trim();
      return {
        html: element.outerHTML.slice(0, 90),
        width: box.width,
        height: box.height,
        hidden: element.closest('[aria-hidden="true"]') !== null,
        inline: element.matches("a") && (element.parentElement?.textContent ?? "").trim() !== text,
      };
    });
  });

/** Controls smaller than 24 px either way (a one-pixel box is text kept for assistive technology, not a control). */
async function smallTargets(page: Page): Promise<string[]> {
  const all = await targets(page);
  return all
    .filter((one) => !one.hidden && !one.inline && one.width > 1 && one.height > 1)
    .filter((one) => one.width < 24 || one.height < 24)
    .map((one) => one.html);
}

for (const screen of SCREENS) {
  test(`every control on the ${screen.id} screen is at least 24 px`, async ({ browser }) => {
    await inPage(browser, { audience: screen.audience, locale: "en", theme: "light" }, async (page) => {
      await openScreen(page, screen, browser);
      expect(await smallTargets(page)).toEqual([]);
    });
  });
}

// web.dev calls a total shift of 0.1 or less good. The server's answers are held for longer than the 300 ms the loading
// placeholder waits, so a slow machine's case is the case on every machine.
const SHIFT_LIMIT = 0.1;
const HOLD_MS = 600;
// Chrome scores a shift by what it moves inside the viewport, so the first view is what is judged. One screen per loading
// shape (posts rows, media cards, organization members table, general settings form, post detail, calendar month) is
// held in Arabic at a phone and a desktop width.
const SHAPE_SCREENS = ["posts", "media", "org-members", "general", "post-detail", "calendar"];
// Screens whose loading regions arrive apart above other content: held in Arabic at a phone width, and the three whose
// layout differs most between the loading and the loaded picture also in English.
const SETTLE_SCREENS = [
  "board",
  "share-calendar",
  "share-links",
  "start",
  "channel-detail",
  "portal-request",
  "queues",
  "audit",
  "archived-workspace",
];
const SETTLE_ENGLISH = ["board", "portal-request", "share-calendar"];
const SHIFT_CASES = [
  ...["workspace", "members", "flags", "security"].map((id) => ({ id, locale: "en" as const, width: 0 })),
  ...SHAPE_SCREENS.flatMap((id) => [390, 1440].map((width) => ({ id, locale: "ar" as const, width }))),
  ...SETTLE_SCREENS.map((id) => ({ id, locale: "ar" as const, width: 390 })),
  ...SETTLE_ENGLISH.map((id) => ({ id, locale: "en" as const, width: 390 })),
];
// A handler registered later runs first, so a screen's own mocked answer would reach the page at once and the hold
// registered first would never see it: every handler waits, once per request, before it answers.
function holdEveryAnswer(page: Page): void {
  const held = new WeakSet<object>();
  const register = page.route.bind(page);
  page.route = ((url, handler, options) =>
    register(
      url,
      async (route, request) => {
        if (!held.has(request)) {
          held.add(request);
          await new Promise((done) => setTimeout(done, HOLD_MS));
        }
        return handler(route, request);
      },
      options,
    )) as Page["route"];
}
// The mobile profile of the performance row runs the page four times slower, so a render that is quick on a runner and
// slow on a phone shifts here as it would there. Chromium only: the session is a DevTools one.
async function slowCpu(page: Page): Promise<void> {
  if (page.context().browser()?.browserType().name() !== "chromium") return;
  const session = await page.context().newCDPSession(page);
  await session.send("Emulation.setCPUThrottlingRate", { rate: 4 });
}
for (const { id, locale, width } of SHIFT_CASES) {
  const where = width === 0 ? "" : ` in ${locale} at ${width} px`;
  test(`the ${id} screen${where} shifts less than ${SHIFT_LIMIT} while it loads, with its data held for ${HOLD_MS} ms`, async ({
    browser,
  }) => {
    const screen = SCREENS.find((entry) => entry.id === id);
    if (!screen) throw new Error(`no screen ${id}`);
    const view = width === 0 ? {} : { viewport: { width, height: 900 } };
    await inPage(browser, { audience: screen.audience, locale, theme: "light", ...view }, async (page) => {
      holdEveryAnswer(page);
      if (width === 390) await slowCpu(page);
      // The faces too: a face that arrives late replaces the fallback and can move every line of text.
      await page.route(/\/api\/|\.woff2?$/, (route) => route.continue());
      await page.addInitScript(() => {
        const w = window as unknown as { __shift: number; __moved: string[] };
        w.__shift = 0;
        w.__moved = [];
        type Rect = { x: number; y: number; width: number; height: number };
        type Source = { node: Element | null; previousRect: Rect; currentRect: Rect };
        type Shift = { value: number; hadRecentInput: boolean; sources: Source[] };
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries() as unknown as Shift[]) {
            if (entry.hadRecentInput) continue;
            w.__shift += entry.value;
            const named = entry.sources.map((source) => {
              const node = source.node;
              if (!node) return "(removed)";
              const { previousRect: was, currentRect: now } = source;
              const box = (rect: Rect) =>
                `${Math.round(rect.x)},${Math.round(rect.y)} ${Math.round(rect.width)}x${Math.round(rect.height)}`;
              return `${node.tagName.toLowerCase()}.${String(node.className).slice(0, 40)} (${box(was)} -> ${box(now)})`;
            });
            const bar = document.querySelector("nav");
            const root = document.documentElement;
            const bearing = bar ? getComputedStyle(bar).position : "none";
            const where = `${innerWidth}x${innerHeight}px, ${root.lang} ${root.dir}, bar ${bearing}`;
            w.__moved.push(`${entry.value.toFixed(3)} [${where}] ${named.join(", ")}`);
          }
        }).observe({ type: "layout-shift", buffered: true });
        addEventListener("resize", () => w.__moved.push(`(resized to ${innerWidth}px)`));
      });
      await openScreen(page, screen, browser);
      await page.evaluate(() => document.fonts.ready);
      await page.evaluate(
        () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
      );
      const seen = await page.evaluate(() => {
        const w = window as unknown as { __shift: number; __moved: string[] };
        return { shift: w.__shift, moved: w.__moved };
      });
      expect(seen.shift, `what moved: ${seen.moved.join(" | ")}`).toBeLessThan(SHIFT_LIMIT);
    });
  });
}

for (const locale of ["en", "ar"] as const) {
  test(`a page's title weighs more than the button beside it (${locale})`, async ({ browser }) => {
    const { workspace } = await loadFounder();
    await inPage(browser, { audience: "founder", locale, theme: "light" }, async (page) => {
      await page.goto(`/w/${workspace.id}/posts`);
      const weight = (element: Element) => Number(getComputedStyle(element).fontWeight);
      const title = await page.locator("main h1").evaluate(weight);
      const button = await page.getByTestId("posts-new").evaluate(weight);
      expect(title).toBeGreaterThanOrEqual(700);
      expect(title).toBeGreaterThan(button);
    });
  });
}

// A runner's fallback face is wider than the web font, and a top bar that wraps with one face and not with the other
// moves the whole page when the web font arrives. The web fonts are blocked and the text is spaced wider than any
// face would set it, so the check is the same on every machine.
const WIDE_TEXT = 0.1;
const MIN_SWITCHER = 80;
let secondWorkspace: Promise<unknown> | undefined;
const withSecondWorkspace = (browser: Browser) => {
  secondWorkspace ??= inPage(browser, { audience: "founder", locale: "en", theme: "light" }, (page) =>
    createClient(page, "top-bar-client"),
  );
  return secondWorkspace;
};
for (const locale of ["en", "ar"] as const) {
  for (const width of [1280, 1024, 768, 390]) {
    topBarCase(locale, width);
  }
}

function topBarCase(locale: "en" | "ar", width: number) {
  test(`the top bar has one row at ${width} px (${locale}) with wide fallback text in place of the web fonts`, async ({
    browser,
  }) => {
    const { workspace } = await loadFounder();
    await withSecondWorkspace(browser);
    const options = {
      audience: "founder",
      locale,
      theme: "light",
      viewport: { width, height: 720 },
      bypassCSP: true,
    } as const;
    await inPage(browser, options, async (page) => {
      await page.route(/\.woff2?$/, (route) => route.abort());
      await page.addInitScript((spacing) => {
        const style = document.createElement("style");
        style.textContent = `* { letter-spacing: ${spacing}em !important; }`;
        document.addEventListener("DOMContentLoaded", () => document.head.append(style));
      }, WIDE_TEXT);
      await page.goto(`/w/${workspace.id}`);
      const bar = page.locator("header").first();
      await expect(page.getByTestId("workspace-name")).toBeVisible();
      // One row is the height of its tallest control and the bar's padding; a second row adds a control's height again.
      const seen = await bar.evaluate((header) => ({
        barHeight: header.getBoundingClientRect().height,
        controlHeight: Math.max(
          ...[...header.querySelectorAll("button, input, a")].map((e) => e.getBoundingClientRect().height),
        ),
        switchers: [...header.querySelectorAll('[data-testid="switcher-workspace"]')].map((e) =>
          Math.round(e.getBoundingClientRect().width),
        ),
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        // Pairs of controls whose boxes cross, such as the bell lying over the switcher.
        crossed: [...header.querySelectorAll("button, input, a")]
          .map((e) => e.getBoundingClientRect())
          .filter((box) => box.width > 1)
          .flatMap((one, at, all) =>
            all.slice(at + 1).filter((two) => one.left < two.right - 1 && two.left < one.right - 1),
          ).length,
      }));
      expect(seen.switchers.length, "the one switcher is in the bar").toBe(1);
      for (const switcher of seen.switchers) expect(switcher).toBeGreaterThanOrEqual(MIN_SWITCHER);
      expect(seen.overflow, "the page scrolls sideways by this many px").toBeLessThanOrEqual(0);
      expect(seen.crossed, "controls lying over each other").toBe(0);
      expect(
        seen.barHeight,
        `the bar is ${seen.barHeight} px tall, its tallest control ${seen.controlHeight} px`,
      ).toBeLessThan(seen.controlHeight + 40);
    });
  });
}

// Archive is three steps (open the clients, Archive, confirm) and Restore two; the workspace is active again at the end.
for (const locale of ["en", "ar"] as const) {
  test(`archiving a client states its impact first, marks the workspace read-only, and Restore undoes it (${locale})`, async ({
    browser,
  }) => {
    await inPage(browser, { audience: "founder", locale, theme: "light" }, async (page) => {
      const client = await createClient(page, `Archive target ${randomUUID().slice(0, 8)}`);
      await page.goto(`/o/${client.organization}/clients`);
      const row = page.locator("tr", { hasText: client.name });
      await row.getByTestId("workspace-archive").click();
      const dialog = page.getByRole("dialog");
      await expect(dialog).toContainText(message("archive.impact", locale));
      await dialog.getByRole("button", { name: message("archive.archive", locale) }).click();
      await expect(dialog).toBeHidden();
      await expect(row).toHaveCount(0);
      await page.goto(`/w/${client.id}`);
      const banner = page.getByTestId("archived-banner");
      await expect(banner).toContainText(client.name);
      await banner.getByTestId("workspace-restore").click();
      await expect(banner).toBeHidden();
    });
  });
}

// The Sunday Europe springs forward in the next year, at 00:00 UTC: always ahead of today, so a clock fixed a few days
// before it never goes stale.
const FORWARD = (() => {
  const year = new Date().getUTCFullYear() + 1;
  const lastDay = new Date(Date.UTC(year, 2, 31));
  return new Date(Date.UTC(year, 2, 31 - lastDay.getUTCDay()));
})();
const daysBefore = (days: number) => new Date(FORWARD.getTime() - days * 86_400_000);
const dayOf = (at: Date) => at.toISOString().slice(0, 10);

// The queue screen from fixed answers, with the browser's date fixed a week before the Berlin spring-forward: the ten
// slots show in the queue's zone with their UTC instant on hover, and the slot that sits in the gap is warned about.
test("queue screen previews 10 slots with UTC on hover and warns on a DST gap", async ({ page }) => {
  const { workspace } = await loadFounder();
  const fixed = daysBefore(8);
  await page.clock.setFixedTime(fixed);
  await fulfilQueues(page, workspace.id);
  await page.goto(`/w/${workspace.id}/queues`);
  const slots = page.getByTestId("queue-preview").locator("li time");
  await expect(slots).toHaveCount(10);
  await expect(slots.first()).toHaveAttribute("title", /UTC/);
  await expect(slots.first()).toHaveAttribute("datetime", `${dayOf(fixed)}T01:30:00Z`);
  await expect(page.getByTestId("queue-dst-note")).toContainText("the slot stays at 02:30 local");
});

// Deleting from each screen: the dialog says what happens to the posts, the confirm sends the version read, and the card
// is gone without a reload.
test("a queue is deleted from its dialog and leaves the list", async ({ page }) => {
  const { workspace } = await loadFounder();
  const base = `**/api/v1/workspaces/${workspace.id}/queues/${QUEUE_ANSWER.id}`;
  await fulfilQueues(page, workspace.id);
  await page.route(`${base}/impact`, (route) =>
    route.fulfill({ json: { data: { held: 2, would_miss: [], truncated: false } } }),
  );
  let sentVersion: string | undefined;
  await page.route(base, (route) => {
    if (route.request().method() !== "DELETE") return route.fallback();
    sentVersion = route.request().headers()["if-match"];
    return route.fulfill({ status: 204 });
  });
  await page.goto(`/w/${workspace.id}/queues`);
  await page.getByTestId("action-menu").click();
  await page.getByTestId("queue-delete").click();
  await expect(page.getByTestId("queue-impact")).toContainText("ordinary posts");
  await page.getByTestId("queue-impact-confirm").click();
  await expect(page.getByTestId("queue-card")).toHaveCount(0);
  expect(sentVersion).toBe(`"${QUEUE_ANSWER.version}"`);
});

test("a recurring post is deleted from its dialog and leaves the list", async ({ page }) => {
  const { workspace } = await loadFounder();
  const base = `**/api/v1/workspaces/${workspace.id}/recurrence-rules/${RULE_ANSWER.id}`;
  await fulfilRecurring(page, workspace.id);
  let sentVersion: string | undefined;
  await page.route(base, (route) => {
    if (route.request().method() !== "DELETE") return route.fallback();
    sentVersion = route.request().headers()["if-match"];
    return route.fulfill({ status: 204 });
  });
  await page.goto(`/w/${workspace.id}/recurring`);
  await page.getByTestId("action-menu").click();
  await page.getByTestId("recurring-delete").click();
  await expect(page.getByTestId("recurring-delete-dialog")).toContainText("This cannot be undone");
  await page.getByTestId("recurring-delete-confirm").click();
  await expect(page.getByTestId("recurring-card")).toHaveCount(0);
  expect(sentVersion).toBe(`"${RULE_ANSWER.version}"`);
});

// A dialog that is taller than the window is bounded by it and scrolls inside, so its last button stays reachable: the queue
// editor with seven weekly slots in a window of 560 px.
test("a dialog taller than the viewport scrolls inside and reaches its last button", async ({ page }) => {
  const { workspace } = await loadFounder();
  await page.setViewportSize({ width: 1280, height: 560 });
  await fulfilQueues(page, workspace.id);
  await page.goto(`/w/${workspace.id}/queues`);
  await page.getByTestId("queue-new").click();
  for (let slot = 0; slot < 7; slot += 1) await page.getByTestId("queue-add-slot").click();
  const save = page.getByTestId("queue-save");
  await save.scrollIntoViewIfNeeded();
  await expect(save).toBeInViewport();
  const dialog = page.getByRole("dialog");
  const box = await dialog.boundingBox();
  expect(box?.height ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(560);
});

// The recurring posts screen from fixed answers, with the browser's date fixed four days before the Berlin spring-forward:
// the form for the rule previews its next five dates in the rule's zone with the UTC instant on hover, and says the post
// stays at its local time across the clock change.
test("recurring form previews the next 5 dates in the post zone with the DST note", async ({ page }) => {
  const { workspace } = await loadFounder();
  const fixed = daysBefore(4);
  await page.clock.setFixedTime(fixed);
  // The real session ends before the fixed date, so the "session is about to end" dialog would cover the screen and take
  // every click; the session answer is given an end after it.
  await page.route("**/api/auth/get-session", async (route) => {
    const answer = await route.fetch();
    const body = (await answer.json()) as {
      session?: { expiresAt: string };
      data?: { session?: { expiresAt: string } };
    };
    const session = body.session ?? body.data?.session;
    if (session) session.expiresAt = new Date(FORWARD.getTime() + 365 * 86_400_000).toISOString();
    await route.fulfill({ response: answer, json: body });
  });
  await fulfilRecurring(page, workspace.id);
  await page.goto(`/w/${workspace.id}/recurring`);
  await page.getByTestId("recurring-edit").click();
  const editor = page.getByTestId("recurring-editor");
  const dates = editor.getByTestId("recurring-preview").locator("li time");
  await expect(dates).toHaveCount(5);
  await expect(dates.first()).toHaveAttribute("title", /UTC/);
  await expect(dates.first()).toHaveAttribute("datetime", `${dayOf(fixed)}T08:00:00Z`);
  await expect(editor.getByTestId("recurring-dst-note")).toContainText("the post stays at 09:00 local");
});

// The calendar library draws its grid with styles it sets from script: each of the four views must show the seeded posts
// with no refusal by the production content policy (`inPage` also checks once more when the page is done).
test("the calendar draws its seeded posts in all four views under the production content policy", async ({
  browser,
}) => {
  const screen = SCREENS.find((candidate) => candidate.id === "calendar");
  if (screen === undefined) throw new Error("the catalogue has no calendar screen");
  await inPage(browser, { audience: "founder", locale: "en", theme: "light" }, async (page) => {
    await openScreen(page, screen, browser);
    for (const view of ["month", "week", "day", "list"]) {
      await page.getByTestId(`calendar-view-${view}`).click();
      await expect(page.getByTestId("calendar-page")).toHaveAttribute("data-view", view);
      await expect(page.getByTestId("calendar-card").filter({ hasText: "Launch day teaser" })).toBeVisible();
      await expectNoPolicyViolation(page);
    }
  });
});

// An item of the grid, not the scrolling region or the page body, which also hold a card and take the keyboard.
const EVENT = "[data-testid='calendar-grid'] [tabindex]:has([data-testid='calendar-card'])";
const eventOf = (page: Page) => page.locator(EVENT).first();
const calendarScreen = () => {
  const screen = SCREENS.find((candidate) => candidate.id === "calendar");
  if (screen === undefined) throw new Error("the catalogue has no calendar screen");
  return screen;
};

// WCAG 2.1.4: the move key does nothing while single-key shortcuts are off, the remapped key starts a move and the old
// one does not, and a letter typed in a field is typed.
test("with single-key shortcuts off, M does nothing; remapped, the new key enters move mode; in a text field it types", async ({
  browser,
}) => {
  const screen = calendarScreen();
  const settings: Array<[Record<string, string>, string, boolean]> = [
    [{ "shoutory.shortcuts": "off" }, "m", false],
    [{ "shoutory.move_key": "j" }, "m", false],
    [{ "shoutory.move_key": "j" }, "j", true],
  ];
  for (const [stored, key, starts] of settings) {
    await inPage(browser, { audience: "founder", locale: "en", theme: "light" }, async (page) => {
      await page.addInitScript((values) => {
        for (const [name, value] of Object.entries(values)) localStorage.setItem(name, value);
      }, stored);
      await openScreen(page, screen, browser);
      await eventOf(page).focus();
      await page.keyboard.press(key);
      const live = page.getByTestId("move-live");
      if (starts) await expect(live).not.toHaveText("");
      else await expect(live).toHaveText("");
    });
  }
  await inPage(browser, { audience: "founder", locale: "en", theme: "light" }, async (page) => {
    await page.goto("/account/profile");
    const field = page.getByTestId("move-key");
    await field.fill("");
    await field.press("x");
    await expect(field).toHaveValue("x");
  });
});

// The whole path from an item to its new time with the keyboard alone, and the item then shows at the new time.
test("keyboard only: open a post, reschedule it to tomorrow 10:00, and the item moves", async ({
  browser,
}) => {
  const screen = calendarScreen();
  await inPage(browser, { audience: "founder", locale: "en", theme: "light" }, async (page) => {
    // What the page sent is what the next read of the calendar holds: the time comes from the request, not from the test.
    let sent: { local_due: string; due_tz: string; variant_id: string } | null = null;
    await openScreen(page, screen, browser);
    await page.route("**/posts/*/reschedule", (route) => {
      sent = route.request().postDataJSON();
      return route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          data: {
            post_id: "post",
            variant_id: sent?.variant_id,
            due_at: `${sent?.local_due}:00.000Z`,
            due_tz: sent?.due_tz,
          },
        }),
      });
    });
    // A fetch from a route goes to the stack, which holds no posts, not to the screen's own answer; so the answer is the
    // screen's items with the first one at the time the page sent.
    await page.route("**/api/v1/workspaces/*/calendar?*", (route) => {
      const items = CALENDAR_ITEMS.map((item, at) =>
        at === 0 && sent !== null
          ? { ...item, due_at: `${sent.local_due}:00.000Z`, local_due: `${sent.local_due}:00` }
          : item,
      );
      return route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ data: { items, truncated: false } }),
      });
    });
    const tabTo = async (selector: string) => {
      for (let step = 0; step < 80; step++) {
        await page.keyboard.press("Tab");
        if (await page.evaluate((css) => document.activeElement?.matches(css) ?? false, selector)) return;
      }
      throw new Error(`Tab never reached ${selector}`);
    };
    await tabTo(EVENT);
    await page.keyboard.press("Enter");
    await tabTo("[data-testid='quick-reschedule']");
    await page.keyboard.press("Enter");
    await page.getByTestId("schedule-when").fill("2026-12-03T10:00");
    await tabTo("[data-testid='reschedule-save']");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("quick-view")).toHaveCount(0);
    expect(sent).toMatchObject({ local_due: "2026-12-03T10:00", due_tz: "UTC" });
    const moved = page.getByTestId("calendar-card").filter({ hasText: "Launch day teaser" });
    await expect(moved.getByTestId("card-time")).toContainText("10:00");
  });
});

test("at 320 px the List view is shown and no horizontal scroll appears", async ({ browser }) => {
  const screen = calendarScreen();
  const viewport = { width: 320, height: 700 };
  await inPage(browser, { audience: "founder", locale: "en", theme: "light", viewport }, async (page) => {
    await openScreen(page, screen, browser);
    await page.goto(`${new URL(page.url()).pathname}?date=${CALENDAR_DATE}`);
    await expect(page.getByTestId("calendar-page")).toHaveAttribute("data-view", "list");
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
  });
});

// The columns scroll inside their own box, hidden text in their cards included, so the page itself never does.
test("the board has no sideways scroll at 768 px (ar)", async ({ browser }) => {
  const { workspace } = await loadFounder();
  const viewport = { width: 768, height: 720 };
  await inPage(browser, { audience: "founder", locale: "ar", theme: "light", viewport }, async (page) => {
    await fulfilBoard(page, workspace.id);
    await page.goto(`/w/${workspace.id}/board`);
    await expect(page.getByTestId("board-card")).toHaveCount(4);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
  });
});

// A stream that cannot open shows how old the screen is; when the stream is back the next try refreshes it.
test("SSE pause shows as of {time} and a reconnect refreshes the items", async ({ browser }) => {
  test.setTimeout(120_000);
  const screen = calendarScreen();
  await inPage(browser, { audience: "founder", locale: "en", theme: "light" }, async (page) => {
    await page.route("**/api/v1/workspaces/*/events", (route) => route.abort());
    await openScreen(page, screen, browser);
    await expect(page.getByTestId("calendar-as-of")).toBeVisible({ timeout: 20_000 });
    await page.unroute("**/api/v1/workspaces/*/events");
    await expect(page.getByTestId("calendar-as-of")).toBeHidden({ timeout: 45_000 });
  });
});

// The screen in Arabic is mirrored by direction, not by copied rules, and its digits stay Latin by default.
test("Arabic calendar renders mirrored with logical CSS and Latin digits and passes axe in Month, Week, Day and List", async ({
  browser,
}) => {
  const screen = calendarScreen();
  await inPage(browser, { audience: "founder", locale: "ar", theme: "light" }, async (page) => {
    await openScreen(page, screen, browser);
    for (const view of ["month", "week", "day", "list"]) {
      await page.getByTestId(`calendar-view-${view}`).click();
      await expect(page.getByTestId("calendar-grid")).toHaveAttribute("dir", "rtl");
      await expect(page.getByTestId("calendar-heading")).not.toHaveText(/[٠-٩]/);
      expect(await axeViolations(page)).toEqual([]);
    }
  });
});

// The grid in English, and the week and the list in the dark theme: the scan of each view the screen can show.
for (const [locale, theme, views] of [
  ["en", "light", ["month", "week", "day", "list"]],
  ["en", "dark", ["week", "list"]],
  ["ar", "dark", ["week", "list"]],
] as const) {
  test(`the calendar passes axe in ${views.join(", ")} (${locale}, ${theme})`, async ({ browser }) => {
    const screen = calendarScreen();
    await inPage(browser, { audience: "founder", locale, theme }, async (page) => {
      await openScreen(page, screen, browser);
      for (const view of views) {
        await page.getByTestId(`calendar-view-${view}`).click();
        await expect(page.getByTestId("calendar-card").first()).toBeVisible();
        expect(await axeViolations(page)).toEqual([]);
      }
    });
  });
}

test("with reduced motion the calendar shows no animation", async ({ browser }) => {
  const screen = calendarScreen();
  await inPage(browser, { audience: "founder", locale: "en", theme: "light" }, async (page) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openScreen(page, screen, browser);
    const month = page.getByTestId("calendar-view-month");
    // The press puts a ring on this button. Only the reduced-motion rule of the tokens can cut this second short.
    await month.evaluate((button: HTMLElement) => {
      button.style.transition = "box-shadow 1s";
    });
    await month.click();
    await expect(month).toHaveAttribute("aria-pressed", "true");
    // That rule leaves 0.01 ms, not nothing, so a change of style still counts as an animation: only a longer one moves.
    const moving = await page.evaluate(
      () =>
        document
          .getAnimations()
          .filter((one) => Math.round(Number(one.effect?.getComputedTiming().duration) * 1000) > 10).length,
    );
    expect(moving).toBe(0);
  });
});

// The one place the chip's name is asserted: the dot never stands alone, the name beside it is the label's own, and the
// dot passes the colour checks in both themes.
for (const theme of ["light", "dark"] as const) {
  test(`a label chip shows its name beside its colour dot and passes axe (${theme})`, async ({ browser }) => {
    const screen = SCREENS.find((entry) => entry.id === "labels");
    if (!screen) throw new Error("no labels screen");
    await inPage(browser, { audience: "founder", locale: "en", theme }, async (page) => {
      await openScreen(page, screen, browser);
      const chip = page.getByTestId("label-chip").first();
      await expect(chip).toContainText("Promo");
      await expect(chip.locator("[data-colour]")).toHaveAttribute("data-colour", "red");
      expect(await axeViolations(page)).toEqual([]);
    });
  });
}

// The comment box opens from the keyboard, starts at "Team only" with the chip's note spoken, and passes axe.
for (const locale of ["en", "ar"] as const) {
  test(`the comment box opens from the keyboard with the chip at team only and passes axe (${locale})`, async ({
    browser,
  }) => {
    const screen = SCREENS.find((entry) => entry.id === "post-detail");
    if (!screen) throw new Error("no post-detail screen");
    await inPage(browser, { audience: "founder", locale, theme: "light" }, async (page) => {
      await openScreen(page, screen, browser);
      const button = page.getByTestId("comment-whole-post");
      await button.focus();
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("comment-popover")).toBeVisible();
      await expect(page.getByTestId("comment-visibility-team")).toHaveAttribute("data-selected", "true");
      await expect(page.getByTestId("comment-visibility-note")).toHaveAttribute("role", "status");
      expect(await axeViolations(page)).toEqual([]);
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("comment-popover")).toHaveCount(0);
      await expect(button).toBeFocused();
    });
  });
}

// Last in its project: this person makes an organization of their own, which nothing after it may count on. They signed
// up through an invitation they never accepted, so they have no workspace and are shown the form that makes one.
test("a creator-only account shows no organization, client or billing UI, and gets its workspace from one form", async ({
  browser,
  page: inviter,
}) => {
  test.setTimeout(180_000);
  const { workspace } = await loadFounder();
  const { account, secret } = await createMember({
    browser,
    inviter,
    label: "creator-only",
    workspaces: [workspace],
    // The person needs the invitation to sign up, not the workspace: the invitation stays pending.
    accept: false,
  });
  await inPage(browser, { audience: "signed-out", locale: "en", theme: "light" }, async (page) => {
    await signIn(page, account);
    await page.waitForURL(/\/mfa/);
    await page.getByTestId("mfa-code").fill(await nextTotp(secret));
    await page.getByTestId("mfa-submit").click();
    await page.getByTestId("onboarding-organization").fill("Just me");
    await page.getByTestId("onboarding-workspace").fill("My space");
    await page.getByTestId("onboarding-type-personal").click();
    await page.getByTestId("onboarding-create").click();
    await page.getByTestId("onboarding-later").click();
    await page.waitForURL(/\/w\//);
    await expect(page.getByTestId("workspace-name")).toBeVisible();
    await expect(page.getByTestId("switcher-organization")).toHaveCount(0);
    await expect(page.locator('a[href*="/clients"], a[href*="/billing"]')).toHaveCount(0);
  });
});
