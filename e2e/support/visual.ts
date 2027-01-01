import { inflateSync } from "node:zlib";
import type { Locator, Page } from "@playwright/test";

// The part Playwright's default takes from the project's name is fixed as `-visual` for both language projects, so the
// committed pictures keep their paths whatever the projects are called.
export const VISUAL_SNAPSHOT_PATH =
  "{snapshotDir}/{testFileDir}/{testFileName}-snapshots/{arg}-visual{-snapshotSuffix}{ext}";

// The button that names the open workspace, whose name differs from run to run.
const TOP_BAR = ['[data-testid="switcher-workspace"]'];
const HEADING = '[data-testid="workspace-name"]';

// A column of a table on a wide screen, and the same value in each card where the table is a list of cards.
const cells = (table: string, ...columns: number[]): string[] =>
  columns.flatMap((column) => [
    `[data-testid="${table}"] tbody td:nth-child(${column})`,
    `[data-testid="${table}"] dl > div:nth-child(${column}) > dd`,
  ]);

// Only what differs from run to run is masked (random names, addresses, times, counts); the rest is compared.
const VOLATILE: Readonly<Record<string, readonly string[]>> = {
  workspace: [HEADING],
  "archived-workspace": [HEADING],
  profile: ['main input[name="name"]', 'main input[type="email"]'],
  security: ['[data-testid="change-email-current"]', ...cells("sessions-scroll", 1, 2)],
  "security-providers": ['[data-testid="change-email-current"]'],
  general: ['main input[name="name"]', 'main input[name="slug"]', '[data-testid="workspace-avatar"]'],
  members: [...cells("members-scroll", 1), ...cells("invitations-scroll", 1, 3)],
  // A custom role is named with a run's tag by the journeys, and its member and invitation counts follow them.
  roles: cells("roles-scroll", 1, 3, 4),
  "org-members": [...cells("org-members-scroll", 1), ...cells("org-invitations-scroll", 1, 3)],
  // Its invitation is fixed, so only the members' names are masked.
  "org-members-invited": cells("org-members-scroll", 1),
  clients: cells("clients-scroll", 1, 2),
  // Other specs name workspaces with a run's random tag.
  "org-data": ["main li a"],
  // The logo picker shows the name of the organization's first workspace, which other specs seeded with a random one.
  "org-branding": ['[data-testid="branding-logo-workspace"]'],
  flags: ['[data-testid="flag-remove-by"]'],
  releases: ['[data-testid="release-migrations"]'],
  // The page shows the version the web build was made from, which moves with every release.
  about: ['[data-testid="about-version"]'],
  developers: ['[data-testid="start-version"]'],
  // The signed-in account's name and address carry a run's random tag.
  "device-review": ['[data-testid="device-account"]'],
};

// The server's own values that change from run to run keep the same shape every run: a time is shown at its length.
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
  // What the stack that runs the tests has wrong with it would put a dot in the rail of every founder screen.
  await rewrite(/\/api\/v1\/admin\/monitoring\/attention$/, (body) => {
    const causes = (body.data as Json | undefined) ?? body;
    causes.list = [];
    causes.unavailable = [];
  });
  // The running version moves with every release, so the baselines are always taken against this one.
  await rewrite(/\/api\/v1\/admin\/system$/, (body) => {
    const system = (body.data as Json | undefined) ?? body;
    system.version = FIXED_VERSION;
  });
}

const FIXED_WORKSPACE = "3f9c2b7e-8a1d-4c6f-b5e2-9d07a4c1e8f3";
const WORKSPACE_TEXTS = ["start-workspace", "start-request"];

// The developer page prints the workspace's id, which is random per run. A mask would not hold the picture still: a
// browser may break a line after a hyphen before a letter and not before a digit, so the text itself is replaced.
export async function fixWorkspaceId(page: Page): Promise<void> {
  const id = /\/w\/([^/]+)/.exec(new URL(page.url()).pathname)?.[1];
  if (id === undefined) throw new Error(`no workspace id in the address ${page.url()}`);
  for (const testId of WORKSPACE_TEXTS) {
    const found = await page.getByTestId(testId).evaluate(
      (root, [from, to]) => {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let count = 0;
        for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
          if (!node.data.includes(from)) continue;
          node.data = node.data.replaceAll(from, to);
          count++;
        }
        return count;
      },
      [id, FIXED_WORKSPACE] as const,
    );
    if (found === 0) throw new Error(`the workspace id is not in the text of ${testId}`);
  }
}

interface Raster {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
}

function unfilter(raw: Buffer, width: number, height: number, channels: number): Uint8Array {
  const stride = width * channels;
  const out = new Uint8Array(stride * height);
  const known = (i: number, row: number) => (i < 0 || row < 0 ? 0 : (out[row * stride + i] ?? 0));
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)] ?? 0;
    for (let i = 0; i < stride; i++) {
      const left = known(i - channels, y);
      const up = known(i, y - 1);
      const base = [0, left, up, (left + up) >> 1, paeth(left, up, known(i - channels, y - 1))][filter] ?? 0;
      out[y * stride + i] = ((raw[y * (stride + 1) + 1 + i] ?? 0) + base) & 255;
    }
  }
  return out;
}

function paeth(left: number, up: number, corner: number): number {
  const fromLeft = Math.abs(up - corner);
  const fromUp = Math.abs(left - corner);
  const fromCorner = Math.abs(left + up - 2 * corner);
  if (fromLeft <= fromUp && fromLeft <= fromCorner) return left;
  return fromUp <= fromCorner ? up : corner;
}

// Decodes the PNG a Playwright screenshot is: 8 bits, RGB or RGBA, not interlaced.
function decodePng(png: Buffer): Raster {
  const parts: Buffer[] = [];
  let width = 0;
  let height = 0;
  let channels = 0;
  for (let at = 8; at < png.length; ) {
    const size = png.readUInt32BE(at);
    const kind = png.toString("latin1", at + 4, at + 8);
    if (kind === "IHDR") {
      width = png.readUInt32BE(at + 8);
      height = png.readUInt32BE(at + 12);
      channels = { 2: 3, 6: 4 }[png[at + 17] ?? 0] ?? 0;
      if (png[at + 16] !== 8 || channels === 0 || png[at + 20] !== 0) throw new Error("unsupported PNG");
    }
    if (kind === "IDAT") parts.push(png.subarray(at + 8, at + 8 + size));
    at += 12 + size;
  }
  const pixels = unfilter(inflateSync(Buffer.concat(parts)), width, height, channels);
  const rgba = new Uint8Array(width * height * 4).fill(255);
  for (let i = 0; i < width * height; i++) {
    for (let c = 0; c < channels; c++) rgba[i * 4 + c] = pixels[i * channels + c] ?? 0;
  }
  return { width, height, rgba };
}

// The squared colour distance of Playwright's baseline compare (pixelmatch's YIQ weights), on colours blended over white.
function colourDelta(a: Uint8Array, b: Uint8Array, at: number): number {
  const over = (data: Uint8Array, c: number) =>
    255 + ((data[at + c] ?? 0) - 255) * ((data[at + 3] ?? 255) / 255);
  const dr = over(a, 0) - over(b, 0);
  const dg = over(a, 1) - over(b, 1);
  const db = over(a, 2) - over(b, 2);
  const y = dr * 0.29889531 + dg * 0.58662247 + db * 0.11448223;
  const i = dr * 0.59597799 - dg * 0.2741761 - db * 0.32180189;
  const q = dr * 0.21147017 - dg * 0.52261711 + db * 0.31114694;
  return 0.5053 * y * y + 0.299 * i * i + 0.1957 * q * q;
}

// How many pixels of two screenshots differ by more than the baseline compare tolerates: its default per-pixel threshold
// of 0.2, with the same colour metric. Playwright's compare also forgives pixels it judges to be anti-aliasing; this one
// does not, so it is never more lenient than the baseline compare. Pictures of different sizes differ in every pixel.
export function differingPixels(first: Buffer, second: Buffer): number {
  const a = decodePng(first);
  const b = decodePng(second);
  if (a.width !== b.width || a.height !== b.height) return Math.max(a.width * a.height, b.width * b.height);
  const limit = 35215 * 0.2 * 0.2;
  let count = 0;
  for (let at = 0; at < a.rgba.length; at += 4) {
    if (colourDelta(a.rgba, b.rgba, at) > limit) count++;
  }
  return count;
}

// Draws the cell twice in the same page state: a difference between the two draws is something that moves on its own
// (a time, a random value, an animation left running), and a baseline taken of it would fail on the next run. Anti-aliasing
// noise on rounded corners and glyph edges, which the baseline compare also ignores, is not such a difference.
export async function expectSameTwice(
  page: Page,
  cell: string,
  masks: Locator[],
  keep: (first: Buffer, second: Buffer) => Promise<void>,
): Promise<void> {
  const options = { animations: "disabled", caret: "hide", mask: masks } as const;
  const first = await page.screenshot(options);
  const second = await page.screenshot(options);
  const differing = differingPixels(first, second);
  if (differing === 0) return;
  await keep(first, second);
  throw new Error(`${cell}: two draws of the same page state differ in ${differing} pixels`);
}

/** A picture of a failure nobody asked for would be taken, committed and compared as if it were the screen. */
export async function expectNoErrorPanel(page: Page, cell: string): Promise<void> {
  const panels = await page.locator("[data-error-panel]").allInnerTexts();
  if (panels.length > 0) {
    throw new Error(`${cell}: an error panel the screen does not ask for:\n  ${panels.join("\n  ")}`);
  }
}

// At every width nothing may push the page sideways, no word may be wider than the box its text sits in, and a word of
// at most 30 characters is drawn on one line: a column that shrinks to a few letters breaks names and still fits. A
// longer word may break, and so may a piece that holds a digit. Masked areas and anything inside an element marked
// `data-clip` (meant to clip or scroll) are skipped.
export async function expectLayoutFits(page: Page, cell: string, masks: Locator[]): Promise<void> {
  for (const mask of masks) {
    await mask.evaluateAll((nodes) => {
      for (const node of nodes) node.setAttribute("data-clip", "");
    });
  }
  const { wide, viewport } = await page.evaluate(() => ({
    wide: document.documentElement.scrollWidth,
    viewport: document.documentElement.clientWidth,
  }));
  const words = await page.locator("body :not([data-clip]):not([data-clip] *)").evaluateAll((elements) =>
    elements.flatMap((el) => {
      // An inline element has no box of its own; its words sit in the nearest block around it.
      let box = el;
      while (getComputedStyle(box).display.startsWith("inline") && box.parentElement) box = box.parentElement;
      const style = getComputedStyle(box);
      const rect = box.getBoundingClientRect();
      if (rect.width <= 1 || rect.height <= 1 || style.visibility === "hidden") return [];
      const edges = ["paddingLeft", "paddingRight", "borderLeftWidth", "borderRightWidth"] as const;
      const content = edges.reduce((width, edge) => width - Number.parseFloat(style[edge]), rect.width);
      const texts = [...el.childNodes].filter((node): node is Text => node.nodeType === Node.TEXT_NODE);
      // A line may break after a hyphen, so the pieces between hyphens are judged, each alone. A piece with a digit
      // is an id or a number, which may break anywhere.
      const wordsOf = (text: Text) =>
        [...(text.textContent ?? "").matchAll(/[^\s‐-]+/g)].filter((one) => !/\p{Nd}/u.test(one[0]));
      return texts.flatMap((text) =>
        wordsOf(text).flatMap((match) => {
          const range = document.createRange();
          range.setStart(text, match.index);
          range.setEnd(text, match.index + match[0].length);
          const found = `${el.getAttribute("data-testid") ?? el.tagName.toLowerCase()}: "${match[0]}"`;
          if (range.getBoundingClientRect().width > content + 0.5) {
            return [`a word wider than its box, ${found}`];
          }
          // One line may give several rectangles (mixed directions), so lines are told apart by their middles.
          const parts = [...range.getClientRects()].filter((part) => part.width > 0.5);
          const [first] = parts;
          const broken =
            first !== undefined &&
            parts.some((part) => Math.abs(part.top + part.bottom - first.top - first.bottom) > first.height);
          return broken && match[0].length <= 30 ? [`a word broken over two lines, ${found}`] : [];
        }),
      );
    }),
  );
  const problems = [
    ...(wide > viewport ? [`the page is ${wide} px wide in a ${viewport} px viewport`] : []),
    ...words.slice(0, 10),
  ];
  if (problems.length > 0) throw new Error(`${cell}: the layout breaks:\n  ${problems.join("\n  ")}`);
}

export function masksFor(page: Page, screenId: string, signedIn: boolean): Locator[] {
  const selectors = [...(signedIn ? TOP_BAR : []), ...(VOLATILE[screenId] ?? [])];
  return selectors.map((selector) => page.locator(selector));
}
