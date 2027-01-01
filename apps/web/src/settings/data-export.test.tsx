import { afterEach, describe, expect, it, vi } from "vitest";
import {
  callsTo,
  click,
  closeApp,
  confirmPassword,
  json,
  needsPasswordFor,
  openApp,
  pageOf,
  refusal,
  roleOf,
  settle,
  stubApi,
} from "../../test/support/app";

afterEach(closeApp);
afterEach(() => {
  vi.useRealTimers();
});

const PATH = "/w/w1/settings/data";
const EXPORTS = "/api/v1/workspaces/w1/data-exports";
const row = (change: Record<string, unknown>) => ({
  id: "e1",
  state: "ready",
  reason: null,
  byte_size: 3 * 1024 * 1024,
  created_at: "2026-12-01T09:00:00.000Z",
  expires_at: "2026-12-08T09:00:00.000Z",
  ...change,
});
const withRows = (rows: unknown[]) => ({ lifecycle: { exports: pageOf(rows) } });

async function open(api = {}, role = "owner") {
  const stub = stubApi({ workspaces: roleOf(role), ...api });
  const opened = await openApp(PATH);
  await settle();
  return { stub, ...opened };
}

describe("the export states", () => {
  it("shows an empty list with what an export holds", async () => {
    const { host } = await open();
    expect(host.textContent).toMatch(/No exports yet/);
  });

  it.each([
    ["queued", /Being prepared/],
    ["generating", /Being prepared/],
    ["expired", /expired and its files were removed/],
    ["failed", /could not be built/],
  ])("shows %s", async (state, words) => {
    const { host } = await open(withRows([row({ id: `e-${state}`, state })]));
    expect(host.querySelector(`[data-testid="export-${state}"]`)?.textContent).toMatch(words);
  });

  it("says a failure for size apart from another failure", async () => {
    const { host } = await open(withRows([row({ state: "failed", reason: "too_large" })]));
    expect(host.textContent).toMatch(/too large to build/);
  });

  it("shows a ready export with its size, its day in the reader's own zone and one download link per file", async () => {
    localStorage.setItem("shoutory.zone", "Asia/Riyadh");
    const { host } = await open(withRows([row({})]));
    const item = host.querySelector('[data-testid="export-ready"]') as HTMLElement;
    expect(item.textContent).toMatch(/3 MB/);
    expect(item.textContent).toMatch(/December 8, 2026.*12:00.*GMT\+3/);
    const links = [...item.querySelectorAll("a")].map((link) => link.getAttribute("href"));
    expect(links).toEqual([
      `${EXPORTS}/e1/files/manifest.json`,
      `${EXPORTS}/e1/files/posts.jsonl`,
      `${EXPORTS}/e1/files/channels.jsonl`,
    ]);
  });

  it("links each medium of the manifest to the route that serves it", async () => {
    const media = [
      { asset_id: "a1", object_key: "ws/w1/a1/1/original", byte_size: 3, path: `${EXPORTS}/e1/assets/a1` },
      { asset_id: "a2", object_key: "ws/w1/a2/1/original", byte_size: 9, path: `${EXPORTS}/e1/assets/a2` },
    ];
    const { host } = await open({
      lifecycle: {
        exports: pageOf([row({})]),
        manifest: () => json({ format: "jsonl", files: [{ table: "posts" }], media }),
      },
    });
    const links = [...host.querySelectorAll('[data-testid="export-ready"] a')].map((a) =>
      a.getAttribute("href"),
    );
    expect(links).toEqual([
      `${EXPORTS}/e1/files/manifest.json`,
      `${EXPORTS}/e1/files/posts.jsonl`,
      `${EXPORTS}/e1/assets/a1`,
      `${EXPORTS}/e1/assets/a2`,
    ]);
  });

  it("does not offer links for an expired export", async () => {
    const { host } = await open(withRows([row({ state: "expired" })]));
    expect([...host.querySelectorAll("main a")].filter((link) => !link.closest("nav"))).toHaveLength(0);
  });
});

describe("the channel pictures of an export", () => {
  const picture = "channel-00000000-0000-4000-8000-000000000001.webp";
  const linked = async (pictures: string[]) => {
    const manifest = () => json({ format: "jsonl", files: [], pictures });
    const { host } = await open({ lifecycle: { exports: pageOf([row({})]), manifest } });
    const links = [...host.querySelectorAll('[data-testid="export-ready"] a')];
    return links.map((link) => link.getAttribute("href"));
  };

  it("links each one the manifest names, and no name of another shape", async () => {
    expect(await linked([picture])).toEqual([
      `${EXPORTS}/e1/files/manifest.json`,
      `${EXPORTS}/e1/files/${picture}`,
    ]);
    closeApp();
    expect(await linked(["../../me"])).toEqual([]);
  });
});

describe("an export being prepared", () => {
  it("keeps the list when a poll fails, and polls again", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let reads = 0;
    const exports = () => {
      if (++reads === 2) return refusal("internal_error", 500);
      const rows = [row({ state: reads < 3 ? "generating" : "ready" })];
      return json({ data: rows, meta: { next_cursor: null } });
    };
    const { host, stub } = await open({ lifecycle: { exports } });
    const poll = async () => {
      await vi.advanceTimersByTimeAsync(5100);
      await settle();
    };
    await poll();
    expect(callsTo(stub, "GET", EXPORTS)).toHaveLength(2);
    expect(host.querySelector('[data-testid="export-generating"]')).not.toBeNull();
    expect(host.querySelector('main [role="alert"]')).toBeNull();
    await poll();
    expect(host.querySelector('[data-testid="export-ready"]')).not.toBeNull();
  });
});

describe("requesting an export", () => {
  it("sends one keyed request after the password check and shows the new export being prepared", async () => {
    let listed = false;
    const answers = needsPasswordFor("requestExport", () => {
      listed = true;
      return json({ data: { id: "e2", state: "queued" } }, 201);
    });
    const { host, stub } = await open({
      ...answers,
      lifecycle: {
        ...answers.lifecycle,
        exports: () =>
          json({ data: listed ? [row({ id: "e2", state: "queued" })] : [], meta: { next_cursor: null } }),
      },
    });
    click(host.querySelector('[data-testid="export-request"]') as HTMLElement);
    await settle();
    await confirmPassword();
    const posts = callsTo(stub, "POST", EXPORTS);
    expect(posts).toHaveLength(2);
    const keys = posts.map(([, init]) => new Headers(init?.headers).get("Idempotency-Key"));
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
    expect(host.querySelector('[data-testid="export-queued"]')).not.toBeNull();
  });

  it("tells a member without the export code that only an Owner or Admin can export, with no request button", async () => {
    const { host, stub } = await open({}, "editor");
    expect(host.querySelector('[data-testid="export-not-allowed"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="export-request"]')).toBeNull();
    expect(callsTo(stub, "POST", EXPORTS)).toHaveLength(0);
  });
});
