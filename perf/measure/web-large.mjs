// The front end with large data: the calendar, the board and the post list of one workspace that holds 10,000 posts, at the
// slow-mobile profile, in both languages. The vitals come from `web.mjs`; what is here is the data's size, the scripted
// interactions and the rows.
import { chromium } from "@playwright/test";
import { judgeWeb, LIMITS, LOCALES, MOBILE_PROFILE, measurePage, median, VIEWPORTS } from "./web.mjs";

export const LARGE_POSTS = 10_000;
/** The calendar read answers at most this many items for a range; the plant brings the range to it, never past it. */
const CALENDAR_ITEMS = 1000;
const PHONE = VIEWPORTS.find((one) => one.name === "390");
const READY_MS = 30_000;
const STEP_MS = 15_000;
const PAINT_MS = 500;

/** How many posts to add so that the range holds exactly the calendar's cap: the seed's own scheduled posts count too. */
export const topUpCount = (inRange) => Math.max(0, CALENDAR_ITEMS - inRange);

/** The owner and a connected channel the plant needs, from the workspace's rows; a missing one fails here, by name. */
export function plantTarget(rows, workspace) {
  const [found] = rows;
  if (!found?.author) throw new Error(`workspace ${workspace} has no owner to author the planted posts`);
  if (!found.channel)
    throw new Error(`workspace ${workspace} has no connected channel to plant the posts on`);
  return { author: found.author, channel: found.channel };
}

/**
 * The board's presses: a card moved to Draft by its menu, then a card opened, which leaves the board. The columns are
 * read one by one, so the card that offers the move is waited for; a card without the button offers none.
 */
export async function pressBoard(page, press) {
  const card = page
    .getByTestId("board-card")
    .filter({ has: page.getByTestId("board-move") })
    .first();
  await card.waitFor({ timeout: STEP_MS }).catch((error) => {
    throw new Error("no card on the board offers a move to Draft", { cause: error });
  });
  await press("open move menu", card.getByTestId("board-move"));
  await press("pick draft", page.getByTestId("board-move-draft"));
  const confirm = page.getByTestId("board-move-confirm");
  await press("confirm move", confirm);
  await confirm.waitFor({ state: "hidden", timeout: STEP_MS });
  await press("open a card", page.getByTestId("board-card").first());
}

// Only a press or a key counts as an interaction for the INP; a scroll is used here only to make the long list render.
// Each press goes through `press` with a name, so the run says which one was slow.
const LARGE_SCREENS = [
  {
    id: "calendar",
    path: "calendar",
    ready: "calendar-card",
    interact: async (page, press) => {
      await press("next range", page.getByTestId("calendar-next"));
      await press("open a card", page.getByTestId("calendar-card").first());
    },
  },
  {
    id: "board",
    path: "board",
    ready: "board-card",
    interact: pressBoard,
  },
  {
    id: "list",
    path: "posts",
    ready: "post-row",
    interact: async (page, press) => {
      await page.mouse.wheel(0, 3000);
      await press("open a post", page.getByTestId("post-row").first());
    },
  },
];

/**
 * The longest event of each named press: an event belongs to the last press made before it began, both in the page's
 * clock. A press the browser reports no event for, one under the 16 ms it starts at, reads 0.
 */
export function pressTimes(presses, events) {
  return Object.fromEntries(
    presses.map(({ name, at }, index) => {
      const until = presses[index + 1]?.at ?? Number.POSITIVE_INFINITY;
      const own = events.filter((one) => one.start >= at && one.start < until);
      return [name, Math.max(0, ...own.map((one) => one.duration))];
    }),
  );
}

/** The median of each press over the runs that made it. */
export function pressMedians(runs) {
  const names = [...new Set(runs.flatMap((run) => Object.keys(run)))];
  return Object.fromEntries(names.map((name) => [name, median(runs.map((run) => run[name]))]));
}

// Makes the screen's presses with the browser's Event Timing listening, and answers each one's time.
async function timedPresses(page, interact) {
  await page.evaluate(() => {
    window.__presses = [];
    window.__events = [];
    new PerformanceObserver((list) => {
      for (const one of list.getEntries())
        if (one.interactionId) window.__events.push({ start: one.startTime, duration: one.duration });
    }).observe({ type: "event", durationThreshold: 16 });
  });
  await interact(page, async (name, target) => {
    await page.evaluate((pressed) => window.__presses.push({ name: pressed, at: performance.now() }), name);
    await target.click({ timeout: STEP_MS });
  });
  // An event is reported after the frame that answers it has been painted.
  await page.waitForTimeout(PAINT_MS);
  const seen = await page.evaluate(() => ({ presses: window.__presses, events: window.__events }));
  return pressTimes(seen.presses, seen.events);
}

const pressNote = (presses) =>
  Object.keys(presses ?? {}).length === 0
    ? {}
    : {
        note: `presses: ${Object.entries(presses)
          .map(([name, ms]) => `${name} ${ms} ms`)
          .join(", ")}`,
      };

/** One INP row for each screen and language; a screen that could not be driven is a miss with its reason, never dropped. */
export function largeRows(results) {
  return results.map((one) => {
    const name = `web-large inp ${one.screen} ${one.locale} (${PHONE.name})`;
    if (one.error)
      return {
        name,
        value: null,
        limit: LIMITS.inp,
        unit: "ms",
        pass: false,
        note: `not driven: ${one.error}`,
      };
    const judged = judgeWeb({ inp: one.inp }).find((row) => row.name === "inp");
    return { ...judged, name, ...pressNote(one.presses) };
  });
}

/**
 * Measures every screen in each language in one browser. `workspace` is the large workspace; `options` and `storageState`
 * are the signed-in browser context's; `setPreferences(page, locale, theme)` is the e2e helper. A combination that starts
 * after `deadline` (a Date.now() value) is not run, and the answer says so.
 */
export async function measureLarge({
  workspace,
  setPreferences,
  options,
  storageState,
  launchOptions,
  runs,
  deadline,
  log,
}) {
  const browser = await chromium.launch(launchOptions);
  const results = [];
  try {
    for (const locale of LOCALES) {
      for (const screen of LARGE_SCREENS) {
        if (Date.now() > deadline)
          return { results, incomplete: `the deadline passed before ${screen.id} in ${locale}` };
        const open = async (page) => {
          await setPreferences(page, locale, "light");
          await page.goto(`/w/${workspace}/${screen.path}`, { waitUntil: "load" });
          await page.getByTestId(screen.ready).first().waitFor({ timeout: READY_MS });
        };
        const presses = [];
        try {
          const vitals = await measurePage(open, {
            browser,
            runs,
            viewport: PHONE,
            locale,
            profile: PHONE.profile ?? MOBILE_PROFILE,
            contextOptions: { ...options, storageState },
            interact: async (page) => presses.push(await timedPresses(page, screen.interact)),
          });
          results.push({ screen: screen.id, locale, ...vitals, presses: pressMedians(presses) });
          log(`web-large ${screen.id} ${locale}: inp ${vitals.inp}`);
        } catch (error) {
          results.push({ screen: screen.id, locale, error: String(error.message).slice(0, 200) });
          log(`web-large ${screen.id} ${locale} not driven: ${error.message}`);
        }
      }
    }
  } finally {
    await browser.close();
  }
  return { results, incomplete: null };
}
