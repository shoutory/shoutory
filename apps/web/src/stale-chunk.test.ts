import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearStaleChunkFlag, reloadOnStaleChunk } from "./stale-chunk";

let stop: () => void;
const reload = vi.fn();

const failPreload = () => {
  const event = new Event("vite:preloadError", { cancelable: true });
  window.dispatchEvent(event);
  return event;
};

beforeEach(() => {
  sessionStorage.clear();
  reload.mockReset();
  stop = reloadOnStaleChunk(reload);
});
afterEach(() => stop());

describe("a page chunk that no longer exists after a release", () => {
  it("reloads once and holds the error back", () => {
    const event = failPreload();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it("a second failure before a good load is not reloaded again and reaches the error page", () => {
    failPreload();
    const second = failPreload();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(second.defaultPrevented).toBe(false);
  });

  it("a successful load clears the guard so a later release can reload once more", () => {
    failPreload();
    clearStaleChunkFlag();
    failPreload();
    expect(reload).toHaveBeenCalledTimes(2);
  });
});
