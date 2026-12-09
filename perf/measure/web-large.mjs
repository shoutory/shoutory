// The front end with large data: the calendar, the board and the post list of one workspace that holds 10,000 posts, at the
// slow-mobile profile, in both languages. The vitals come from `web.mjs`; what is here is the data's size, the scripted
// interactions and the rows.
import { chromium } from "@playwright/test";
import { judgeWeb, LIMITS, LOCALES, MOBILE_PROFILE, measurePage, VIEWPORTS } from "./web.mjs";

export const LARGE_POSTS = 10_000;
/** The calendar read answers at most this many items for a range; the plant brings the range to it, never past it. */
const CALENDAR_ITEMS = 1000;
const PHONE = VIEWPORTS.find((one) => one.name === "390");
const READY_MS = 30_000;
const STEP_MS = 15_000;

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

// Only a press or a key counts as an interaction for the INP; a scroll is used here only to make the long list render.
const LARGE_SCREENS = [
  {
    id: "calendar",
    path: "calendar",
    ready: "calendar-card",
    interact: async (page) => {
      await page.getByTestId("calendar-next").click({ timeout: STEP_MS });
      await page.getByTestId("calendar-card").first().click({ timeout: STEP_MS });
    },
  },
  {
    id: "board",
    path: "board",
    ready: "board-card",
    interact: async (page) => {
      await page.getByTestId("board-card").first().click({ timeout: STEP_MS });
      const move = page.getByTestId("board-move-draft").first();
      if (await move.count()) await move.click({ timeout: STEP_MS });
    },
  },
  {
    id: "list",
    path: "posts",
    ready: "post-row",
    interact: async (page) => {
      await page.mouse.wheel(0, 3000);
      await page.getByTestId("post-row").first().click({ timeout: STEP_MS });
    },
  },
];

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
    return { ...judgeWeb({ inp: one.inp }).find((row) => row.name === "inp"), name };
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
        try {
          const vitals = await measurePage(open, {
            browser,
            runs,
            viewport: PHONE,
            locale,
            profile: PHONE.profile ?? MOBILE_PROFILE,
            contextOptions: { ...options, storageState },
            interact: screen.interact,
          });
          results.push({ screen: screen.id, locale, ...vitals });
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
