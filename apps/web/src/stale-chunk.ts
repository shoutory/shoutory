const FLAG = "shoutory.stale-chunk-reload";

// A dynamic import that failed: a chunk of an older build, or a network that dropped. The wording is the browser's.
const CHUNK_FAILURE = /dynamically imported module|importing a module script failed|unable to preload/i;
export const isChunkFailure = (error: unknown): boolean =>
  error instanceof Error && (CHUNK_FAILURE.test(error.message) || isChunkFailure(error.cause));

// A storage that refuses access reads as already reloaded, so a failing chunk can never start a reload loop.
function reloaded(): boolean {
  try {
    return sessionStorage.getItem(FLAG) !== null;
  } catch (error) {
    if (error instanceof DOMException) return true;
    throw error;
  }
}

function markReloaded(): void {
  try {
    sessionStorage.setItem(FLAG, "1");
  } catch (error) {
    if (!(error instanceof DOMException)) throw error;
  }
}

// Leaving a page aborts the imports it has not finished, which some browsers report as a failed load. A leave can be
// cancelled, and nothing says so: the person doing anything more on the page does.
const LEAVING = ["beforeunload", "pagehide"] as const;
const STILL_HERE = ["pointerdown", "keydown", "pageshow"] as const;

/**
 * After a release the chunks of the old build are gone. The first failed chunk load reloads the page once, so it fetches
 * the new build; a second failure is left to the error page. A load that fails while the page is being left reloads
 * nothing: the reload would throw the person back.
 */
export function reloadOnStaleChunk(reload: () => void): () => void {
  let leaving = false;
  const leave = () => {
    leaving = true;
  };
  const stay = () => {
    leaving = false;
  };
  const listener = (event: Event) => {
    if (leaving || reloaded()) return;
    markReloaded();
    event.preventDefault();
    reload();
  };
  window.addEventListener("vite:preloadError", listener);
  for (const name of LEAVING) window.addEventListener(name, leave);
  for (const name of STILL_HERE) window.addEventListener(name, stay, true);
  return () => {
    window.removeEventListener("vite:preloadError", listener);
    for (const name of LEAVING) window.removeEventListener(name, leave);
    for (const name of STILL_HERE) window.removeEventListener(name, stay, true);
  };
}

export function clearStaleChunkFlag(): void {
  try {
    sessionStorage.removeItem(FLAG);
  } catch (error) {
    if (!(error instanceof DOMException)) throw error;
  }
}
