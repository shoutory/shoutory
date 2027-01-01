import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeApp, mount } from "../../test/support/app";
import { LoadingStatus } from "./loading-status";

afterEach(closeApp);

const LABEL = "Loading your things";
const SHAPES = ["rows", "cards", "table", "form", "detail", "month", "week"] as const;
type Shape = (typeof SHAPES)[number];

function show(shape: Shape, retry?: () => void, reserve?: string) {
  vi.useFakeTimers();
  const host = mount(
    <LoadingStatus
      label={LABEL}
      shape={shape}
      {...(retry ? { retry } : {})}
      {...(reserve ? { reserve } : {})}
    />,
  );
  const region = host.querySelector('[role="status"]') as HTMLElement;
  const blocks = () => region.querySelectorAll('[aria-hidden="true"]');
  const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));
  return { region, blocks, advance };
}

describe("LoadingStatus", () => {
  it("stays empty for 300 ms, then mounts the blocks and the label together, and at 10 s adds Still loading and Retry above the same blocks", () => {
    const retry = vi.fn();
    const { region, blocks, advance } = show("rows", retry);
    expect(region.getAttribute("aria-busy")).toBe("true");
    advance(299);
    expect(region.textContent).toBe("");
    expect(blocks()).toHaveLength(0);
    advance(1);
    expect(region.textContent).toBe(LABEL);
    const shown = blocks().length;
    expect(shown).toBeGreaterThan(0);
    advance(9_699);
    expect(region.textContent).toBe(LABEL);
    advance(1);
    expect(region.textContent).toContain("Still loading");
    expect(blocks()).toHaveLength(shown);
    const button = region.querySelector("button") as HTMLButtonElement;
    expect(button.textContent).toBe("Retry");
    expect(region.firstElementChild?.contains(button) || region.firstElementChild === button).toBe(true);
    act(() => button.click());
    expect(retry).toHaveBeenCalledOnce();
  });

  it.each(SHAPES)(
    "the %s shape is a busy status named by its label in text only screen readers get, with every block hidden from them",
    (shape) => {
      const { region, blocks, advance } = show(shape);
      advance(300);
      expect(region.getAttribute("role")).toBe("status");
      expect(region.getAttribute("aria-busy")).toBe("true");
      expect(blocks().length).toBeGreaterThan(0);
      const visible = [...region.children].filter((child) => child.getAttribute("aria-hidden") !== "true");
      expect(visible.map((child) => child.textContent)).toEqual([LABEL]);
      expect(visible.every((child) => child.classList.contains("sr-only"))).toBe(true);
    },
  );
});

describe("LoadingStatus reserve", () => {
  it.each(["min-h-24", "md:min-h-24"])(
    "a reserve of %s keeps the region's room and cuts the blocks to it",
    (reserve) => {
      const { region, advance } = show("rows", undefined, reserve);
      advance(300);
      const blocks = region.lastElementChild as HTMLElement;
      expect(region.classList.contains(reserve)).toBe(true);
      expect(blocks.classList.contains("overflow-hidden")).toBe(true);
    },
  );

  it("with no reserve the blocks are not cut", () => {
    const { region, advance } = show("rows");
    advance(300);
    expect((region.lastElementChild as HTMLElement).classList.contains("overflow-hidden")).toBe(false);
  });

  it.each([
    ["month", 42],
    ["week", 49],
  ] as const)("the %s shape draws %i blocks in seven columns", (shape, expected) => {
    const { region, advance } = show(shape);
    advance(300);
    const blocks = [...region.querySelectorAll('[aria-hidden="true"] *')].filter(
      (block) => block.children.length === 0,
    );
    expect(blocks).toHaveLength(expected);
  });
});

describe("LoadingStatus after Retry", () => {
  it("keeps the blocks, drops Still loading, counts 10 s again, and leaves focus on the region", () => {
    const retry = vi.fn();
    const { region, blocks, advance } = show("rows", retry);
    advance(10_000);
    const shown = blocks().length;
    act(() => (region.querySelector("button") as HTMLButtonElement).click());
    expect(retry).toHaveBeenCalledOnce();
    expect(region.textContent).toBe(LABEL);
    expect(blocks()).toHaveLength(shown);
    expect(document.activeElement).toBe(region);
    advance(9_999);
    expect(region.textContent).toBe(LABEL);
    advance(1);
    expect(region.textContent).toContain("Still loading");
  });
});

describe("the blocks that stand for what comes", () => {
  const classesOf = (shape: Shape) => {
    const { region, advance } = show(shape);
    advance(300);
    return [...region.querySelectorAll('[aria-hidden="true"] *')].filter((block) =>
      block.classList.contains("bg-surface-2"),
    );
  };

  // Reduced motion ends every animation at once, so there the pulse is still.
  it.each(SHAPES)("in the %s shape pulse slowly", (shape) => {
    const blocks = classesOf(shape);
    expect(blocks.length).toBeGreaterThan(0);
    for (const block of blocks) expect(block.classList).toContain("animate-pulse");
  });

  it.each(["rows", "cards", "detail"] as const)("in the %s shape have the corners of a card", (shape) => {
    for (const block of classesOf(shape)) expect(block.classList).toContain("rounded-lg");
  });

  it("in the table shape are as tall as its head and rows", () => {
    const [head, ...rows] = classesOf("table");
    expect(head?.classList).toContain("h-10");
    for (const row of rows) expect(row.classList).toContain("h-13");
  });
});

describe("LoadingStatus without a query to run again", () => {
  it("offers Retry at 10 s and Retry reloads the page", () => {
    const reload = vi.fn();
    const original = window.location;
    Object.defineProperty(window, "location", { configurable: true, value: { ...original, reload } });
    try {
      const { region, advance } = show("detail");
      advance(10_000);
      const button = region.querySelector("button") as HTMLButtonElement;
      expect(button.textContent).toBe("Retry");
      act(() => button.click());
      expect(reload).toHaveBeenCalledOnce();
    } finally {
      Object.defineProperty(window, "location", { configurable: true, value: original });
    }
  });
});
