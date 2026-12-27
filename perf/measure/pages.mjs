// The pages suite: each job measures every screen in one language at one width, and says what it did not get to.
import { LOCALES, VIEWPORTS } from "./web.mjs";

/** `all`, or one language and one width such as `ar-1440`. */
export function shardOf(shard) {
  if (shard === "all") return { locales: LOCALES, viewports: VIEWPORTS };
  const [locale, width] = shard.split("-");
  const viewports = VIEWPORTS.filter((one) => one.name === width);
  if (!LOCALES.includes(locale) || viewports.length === 0)
    throw new Error(`unknown shard ${shard}: all, or <${LOCALES.join("|")}>-<width>`);
  return { locales: [locale], viewports };
}

const keyOf = (screen, viewport, locale) => `${screen} ${viewport} ${locale}`;

/** Every screen of the shard that has no row; a screen that failed to open has one, with its error. */
export function notReached(screens, rows, { locales, viewports }) {
  const reached = new Set(rows.map((one) => keyOf(one.screen, one.viewport, one.locale)));
  const planned = locales.flatMap((locale) =>
    viewports.flatMap(({ name: viewport }) =>
      screens.map(({ id: screen }) => ({ screen, viewport, locale })),
    ),
  );
  return planned.filter((one) => !reached.has(keyOf(one.screen, one.viewport, one.locale)));
}

export const notReachedRows = (missed) =>
  missed.map((one) => ({
    name: `web ${keyOf(one.screen, one.viewport, one.locale)} not reached`,
    value: null,
    pass: false,
  }));

/**
 * The password step of a person with a second step, made through the page's own context so that its cookie opens the
 * second step's screen on that page.
 */
export async function passwordStep(page, { origin, email, password }) {
  const answer = await page.request.post(`${origin}/api/auth/sign-in/email`, {
    data: { email, password },
    headers: { origin, "x-shoutory-client": "web" },
  });
  const body = await answer.json();
  if (body.twoFactorRedirect !== true)
    throw new Error(`the sign-in asked for no second step: it answered ${answer.status()}`);
}
