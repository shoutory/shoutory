// Core Web Vitals of the app's screens in a real browser: LCP, INP and CLS from the `web-vitals` package (installed from
// node_modules and injected as a script, never fetched from a CDN) and the idle JavaScript heap. A lab run is one browser
// on one machine, so each screen is loaded three times and the median is kept. Thresholds are web.dev's "good" bounds
// (https://web.dev/articles/vitals, read 2026-12-07).
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { chromium } from "@playwright/test";

const require = createRequire(import.meta.url);
// The package exports only its module and UMD builds; the browser build that defines a global sits beside them.
const WEB_VITALS = readFileSync(
  join(dirname(require.resolve("web-vitals")), "web-vitals.attribution.iife.js"),
  "utf8",
);

export const LIMITS = { lcp: 2500, inp: 200, cls: 0.1 };
/** The throttling a measured run states: Lighthouse's simulated slow 4G with a 4x slower CPU. */
export const MOBILE_PROFILE = { cpuSlowdown: 4, latencyMs: 150, downKbps: 1600, upKbps: 750 };
/** Lighthouse's desktop throttling (https://github.com/GoogleChrome/lighthouse/blob/main/docs/throttling.md, read 2026-12-08). */
export const DESKTOP_PROFILE = { cpuSlowdown: 1, latencyMs: 40, downKbps: 10240, upKbps: 10240 };
// A phone is measured on the slow mobile profile and a desktop window on the desktop one.
export const VIEWPORTS = [
  { name: "390", width: 390, height: 844, profile: MOBILE_PROFILE },
  { name: "1440", width: 1440, height: 900, profile: DESKTOP_PROFILE },
];
export const LOCALES = ["en", "ar"];
const RUNS = 3;
const SETTLE_MS = 500;
const LCP_WAIT_MS = 8000;

export const median = (values) => {
  const numbers = values.filter((one) => typeof one === "number").sort((a, b) => a - b);
  if (numbers.length === 0) return null;
  const middle = Math.floor(numbers.length / 2);
  return numbers.length % 2 === 1 ? numbers[middle] : (numbers[middle - 1] + numbers[middle]) / 2;
};

// Each metric is stored as the browser reports it; INP and CLS are final only when the page is hidden. The attribution of the
// LCP (its element, its picture without the query, and the four parts of its time) and of the CLS (the element that moved in
// the largest shift, when, by how much and from where to where) says what to fix; it carries selectors, addresses without a
// query and numbers only.
// https://web.dev/articles/optimize-lcp for the parts, https://github.com/GoogleChrome/web-vitals for the fields (read 2026-12-09).
const ATTRIBUTED = {
  lcp: [
    "target",
    "url",
    "timeToFirstByte",
    "resourceLoadDelay",
    "resourceLoadDuration",
    "elementRenderDelay",
  ],
  cls: ["largestShiftTarget", "largestShiftValue", "largestShiftTime", "loadState"],
};
/**
 * Runs in the measured page, which gets only this function's text: everything it uses is inside it or an argument, apart
 * from the page's `window`. `vitals` is what the `web-vitals` build defines.
 */
export function collect(attributed, vitals) {
  const keep = (name, from) =>
    Object.fromEntries(
      attributed[name].map((key) => [
        key,
        key === "url" ? String(from[key] ?? "").split(/[?#]/)[0] : (from[key] ?? null),
      ]),
    );
  // A rectangle leaves the page as an empty object unless its numbers are read here.
  const box = (rect) => (rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null);
  const moved = (from) => ({
    largestShiftFrom: box(from.largestShiftSource?.previousRect),
    largestShiftTo: box(from.largestShiftSource?.currentRect),
  });
  window.__vitals = {};
  window.__attribution = {};
  const listeners = { lcp: vitals.onLCP, inp: vitals.onINP, cls: vitals.onCLS };
  for (const [name, listen] of Object.entries(listeners))
    listen(
      (metric) => {
        window.__vitals[name] = metric.value;
        if (attributed[name]) window.__attribution[name] = keep(name, metric.attribution);
        if (name === "cls") Object.assign(window.__attribution.cls, moved(metric.attribution));
      },
      { reportAllChanges: true },
    );
}
// One script, because the order of several init scripts is not defined and `collect` needs the library first.
const COLLECT = `${WEB_VITALS}
(${collect.toString()})(${JSON.stringify(ATTRIBUTED)}, webVitals);`;

async function throttle(page, profile) {
  if (!profile) return;
  const client = await page.context().newCDPSession(page);
  await client.send("Emulation.setCPUThrottlingRate", { rate: profile.cpuSlowdown });
  await client.send("Network.enable");
  await client.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: profile.latencyMs,
    downloadThroughput: (profile.downKbps * 1000) / 8,
    uploadThroughput: (profile.upKbps * 1000) / 8,
  });
}

// A scripted interaction: one press and one key, so the page has an input to time; then the page is hidden so the
// metrics are final.
async function pressAndTab(page) {
  await page.mouse.click(2, 2);
  await page.keyboard.press("Tab");
}

// INP and CLS are final only when the page is hidden; a scripted interaction takes the place of the press and the key.
async function interact(page, scripted = pressAndTab) {
  await scripted(page);
  await page.waitForTimeout(SETTLE_MS);
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

// The first page of a fresh browser can report its largest paint late; wait for it, bounded. A page that paints
// nothing reports no value and is judged a miss.
async function awaitLcp(page) {
  await page
    .waitForFunction(() => window.__vitals.lcp !== undefined, undefined, { timeout: LCP_WAIT_MS })
    .catch((error) => {
      if (error.name !== "TimeoutError") throw error;
    });
}

async function heapMiB(page) {
  const client = await page.context().newCDPSession(page);
  await client.send("Performance.enable");
  const { metrics } = await client.send("Performance.getMetrics");
  const used = metrics.find((one) => one.name === "JSHeapUsedSize")?.value;
  return used === undefined ? null : Math.round((used / 2 ** 20) * 10) / 10;
}

/**
 * Loads `target` (a URL, or an async function that opens the screen on a page) `runs` times in fresh contexts and answers
 * the median LCP, INP and CLS in the page's own clock, and the median idle heap.
 */
export async function measurePage(target, options = {}) {
  const {
    runs = RUNS,
    viewport,
    locale = "en",
    profile = null,
    contextOptions = {},
    browser: shared,
    interact: scripted,
  } = options;
  const browser = shared ?? (await chromium.launch());
  const seen = { lcp: [], inp: [], cls: [], heap: [] };
  const attribution = [];
  try {
    for (let run = 0; run < runs; run += 1) {
      const context = await browser.newContext({ viewport, locale, ...contextOptions });
      try {
        const page = await context.newPage();
        await page.addInitScript(COLLECT);
        await throttle(page, profile);
        if (typeof target === "string") await page.goto(target, { waitUntil: "load" });
        else await target(page);
        await awaitLcp(page);
        await page.waitForTimeout(SETTLE_MS);
        seen.heap.push(await heapMiB(page));
        await interact(page, scripted);
        const { vitals, attributed } = await page.evaluate(() => ({
          vitals: window.__vitals,
          attributed: window.__attribution,
        }));
        for (const name of ["lcp", "inp", "cls"]) seen[name].push(vitals[name] ?? null);
        attribution.push({ lcp: attributed.lcp ?? null, cls: attributed.cls ?? null });
      } finally {
        await context.close();
      }
    }
  } finally {
    if (!shared) await browser.close();
  }
  return {
    runs,
    lcp: median(seen.lcp),
    inp: median(seen.inp),
    cls: median(seen.cls),
    heapMiB: median(seen.heap),
    attribution,
  };
}

/** A pass or a miss for each vital; a vital the browser never reported is a miss with no value. */
export function judgeWeb(vitals) {
  return Object.entries(LIMITS).map(([name, limit]) => ({
    name,
    value: vitals[name] ?? null,
    limit,
    unit: name === "cls" ? "ratio" : "ms",
    pass: typeof vitals[name] === "number" && vitals[name] <= limit,
    // The layout shift is no time.
    ...(name === "cls" ? {} : { kind: "speed" }),
  }));
}

/**
 * The rows of the web phase: for each vital the worst screen against its bound, and a failed row, with its error, for each
 * screen that could not be opened. With no screen measured each vital is a miss with no value.
 */
export function webRows(measured) {
  const done = measured.filter((one) => !one.error);
  const worstRows = Object.keys(LIMITS).map((vital) => {
    const worst = done.filter((one) => typeof one[vital] === "number").sort((a, b) => b[vital] - a[vital])[0];
    const judged = judgeWeb(worst ?? {}).find((one) => one.name === vital);
    return {
      ...judged,
      name: `web ${vital} worst screen${worst ? ` (${worst.screen} ${worst.viewport} ${worst.locale})` : ""}`,
    };
  });
  const failed = measured
    .filter((one) => one.error)
    .map((one) => ({
      name: `web ${one.screen} ${one.viewport} ${one.locale} failed`,
      value: null,
      pass: false,
      note: one.error,
    }));
  return [...worstRows, ...failed];
}

/**
 * Every screen of the e2e list in each viewport and language, with the throttling stated. `open(screen, page, locale)` is
 * the caller's: it sets the language and runs the screen's own function from e2e/support/screens.ts, so the measurement
 * loads what the browser tests load; `contextFor(screen)` gives the browser context options (the session). A combination
 * that starts after `deadline` (a Date.now() value) is not run, and the answer says so. A screen that throws is a row with
 * its `error`. The rows go into `rows` as they are made, so a caller that passes its own array keeps them if this throws.
 */
export async function measureScreens({
  screens,
  open,
  contextFor,
  launchOptions,
  runs,
  deadline,
  log = () => undefined,
  rows = [],
  locales = LOCALES,
  viewports = VIEWPORTS,
}) {
  const browser = await chromium.launch(launchOptions);
  const profiles = Object.fromEntries(viewports.map((one) => [one.name, one.profile]));
  let incomplete = null;
  try {
    for (const locale of locales) {
      for (const viewport of viewports) {
        for (const screen of screens) {
          if (Date.now() > deadline) {
            incomplete = `the deadline passed before ${screen.id} in ${viewport.name} ${locale}`;
            return { rows, incomplete, profiles };
          }
          const where = { screen: screen.id, viewport: viewport.name, locale };
          try {
            const vitals = await measurePage((page) => open(screen, page, locale), {
              browser,
              runs,
              viewport,
              locale,
              profile: viewport.profile,
              contextOptions: contextFor(screen),
            });
            rows.push({ ...where, ...vitals });
            log(
              `${screen.id} ${viewport.name} ${locale}: lcp ${vitals.lcp} inp ${vitals.inp} cls ${vitals.cls}`,
            );
          } catch (error) {
            // One screen that cannot be opened is a row of its own; the screens after it are still measured.
            rows.push({ ...where, error: String(error.message).slice(0, 300) });
            log(`${screen.id} ${viewport.name} ${locale} failed: ${error.message}`);
          }
        }
      }
    }
  } finally {
    await browser.close();
  }
  return { rows, incomplete, profiles };
}
