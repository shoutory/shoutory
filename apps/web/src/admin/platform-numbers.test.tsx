import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type Api,
  byText,
  closeApp,
  json,
  NO_NUMBERS,
  NUMBERS,
  openAdmin,
  pick,
  settle,
} from "../../test/support/app";

afterEach(closeApp);

const PATH = "/admin/numbers";
type Change = Partial<Record<keyof typeof NUMBERS, unknown>>;
const answering = (answer: object): Api => ({ adminNumbers: () => json({ data: answer }) });
const open = (change: Change = {}, path = PATH) => openAdmin(path, answering({ ...NUMBERS, ...change }));
const main = (host: ParentNode) => host.querySelector("main") as HTMLElement;
const value = (host: ParentNode, block: string, name: string) =>
  byText(host.querySelector(`[data-testid="numbers-${block}"]`) as HTMLElement, "dt", name).nextElementSibling
    ?.textContent;
const rows = (host: ParentNode, table: string) => [
  ...host.querySelectorAll<HTMLElement>(`[data-testid="numbers-${table}"] tbody tr`),
];
const cells = (row: HTMLElement) => [...row.children].map((cell) => cell.textContent);
const reads = (stub: { mock: { calls: unknown[][] } }) =>
  stub.mock.calls.map(([url]) => String(url)).filter((url) => url.includes("/admin/platform-numbers"));

describe("the platform numbers", () => {
  it("are read once when opened and once for each other time shown, with no timer", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const { host, stub } = await open();
    await act(async () => void (await vi.advanceTimersByTimeAsync(600_000)));
    expect(reads(stub)).toEqual(["/api/v1/admin/platform-numbers?window=7"]);
    pick(main(host), "Time shown", "Last 30 days");
    await settle();
    expect(reads(stub)).toEqual([
      "/api/v1/admin/platform-numbers?window=7",
      "/api/v1/admin/platform-numbers?window=30",
    ]);
  });

  it("give the totals, by network and by where a post was made, and no engagement", async () => {
    const { host } = await open();
    expect(host.querySelector("h1")?.textContent).toBe("Platform numbers");
    expect(value(host, "posts", "Published")).toBe("8");
    expect(value(host, "posts", "Partly published")).toBe("1");
    expect(value(host, "posts", "Success rate")).toBe("80%");
    expect(cells(rows(host, "networks")[0] as HTMLElement)).toEqual([
      "Fixture Network",
      "8",
      "1",
      "1",
      "2",
      "1",
      "80%",
    ]);
    expect(cells(rows(host, "origins")[0] as HTMLElement)[0]).toBe("Agents");
    expect(value(host, "organizations", "Active")).toBe("1");
    expect(value(host, "now", "People")).toBe("4");
    // Counted in the time shown, so they stand apart from what is there now.
    expect(value(host, "new", "New people")).toBe("2");
    expect(value(host, "now", "Storage used")).toBe("5 MB");
    expect(value(host, "first-post", "Median time from a new organization to that post")).toBe("2 hr");
    expect(main(host).textContent).not.toMatch(/engagement|likes|agency|client/i);
  });
});

describe("the days and the rate", () => {
  it("draw each day's bar to its numbers and mark the two days that are not whole", async () => {
    const { host } = await open();
    const days = rows(host, "days");
    expect(days.map((row) => cells(row).slice(1, 3))).toEqual([
      ["3", "1"],
      ["0", "0"],
      ["8", "0"],
    ]);
    // The fullest day fills the bar, and every other day is measured against it.
    const widths = days.map((row) =>
      [...row.querySelectorAll<HTMLElement>('[aria-hidden="true"] > span')].map(
        (part) => part.style.inlineSize,
      ),
    );
    expect(widths).toEqual([["37.5%", "12.5%"], [], ["100%"]]);
    expect(days.map((row) => /part of the day/i.test(row.textContent ?? ""))).toEqual([true, false, false]);
    expect(days.map((row) => /so far today/i.test(row.textContent ?? ""))).toEqual([false, false, true]);
    expect(days[0]?.textContent).toContain("November 12, 2026");
    expect(host.querySelector('[data-testid="numbers-days"] thead')?.textContent).toContain("Day (UTC)");
  });

  it.each([
    ["no ending", null, "Not available"],
    ["all but one in ten thousand", 0.9999, "99.9%"],
    ["every one", 1, "100%"],
    ["none", 0, "0%"],
  ])("say the success rate with %s", async (_case, rate, said) => {
    const { host } = await open({ posts: { ...NUMBERS.posts, success_rate: rate } });
    expect(value(host, "posts", "Success rate")).toBe(said);
  });
});

describe("what there is nothing to show of", () => {
  it("say that nothing is published yet, and still count who is here", async () => {
    const { host } = await openAdmin(PATH, answering(NO_NUMBERS));
    expect(main(host).textContent).toMatch(/nothing published yet/i);
    expect(host.querySelectorAll("main table")).toHaveLength(0);
    expect(host.querySelector('[data-testid="numbers-posts"] dl')).toBeNull();
    expect(value(host, "now", "People")).toBe("4");
    expect(value(host, "first-post", "Median time from a new organization to that post")).toBe(
      "Not available",
    );
  });

  it("since the start hold no day table and nothing named new", async () => {
    const all = { people: { total: 4, new: null }, workspaces: { total: 3, new: null } };
    const { host, stub } = await open(
      { ...all, channels: { total: 5, new: null }, by_day: null },
      `${PATH}?window=all`,
    );
    expect(reads(stub)).toEqual(["/api/v1/admin/platform-numbers?window=all"]);
    expect(host.querySelector('[data-testid="numbers-days"]')).toBeNull();
    expect(host.querySelector('[data-testid="numbers-now"]')?.textContent).not.toMatch(/new /i);
    expect(host.querySelector('[data-testid="numbers-new"]')).toBeNull();
  });

  it("wait a minute for the time since the start, and ask for it once while it is on its way", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const waiting: (() => void)[] = [];
    const held = () =>
      new Promise<Response>((answer) => void waiting.push(() => answer(json({ data: NUMBERS }))));
    const { host, stub } = await openAdmin(`${PATH}?window=all`, { adminNumbers: held });
    expect(timeout).toHaveBeenCalledWith(60_000);
    pick(main(host), "Time shown", "Last 7 days");
    await settle();
    pick(main(host), "Time shown", "Since the start");
    await settle();
    expect(reads(stub).filter((url) => url.endsWith("window=all"))).toHaveLength(1);
    for (const answer of waiting) answer();
    await settle();
    expect(value(host, "posts", "Published")).toBe("8");
    timeout.mockRestore();
  });

  it("say that no post finished in a quiet span, instead of a table of nothing", async () => {
    const { host } = await open({ by_network: [], by_origin: [] });
    expect(host.querySelector('[data-testid="numbers-networks"]')).toBeNull();
    expect(main(host).textContent).toMatch(/no post finished in this time/i);
  });
});
