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

/**
 * After a release the chunks of the old build are gone. The first failed chunk load reloads the page once, so it fetches
 * the new build; a second failure is left to the error page.
 */
export function reloadOnStaleChunk(reload: () => void): () => void {
  const listener = (event: Event) => {
    if (reloaded()) return;
    markReloaded();
    event.preventDefault();
    reload();
  };
  window.addEventListener("vite:preloadError", listener);
  return () => window.removeEventListener("vite:preloadError", listener);
}

export function clearStaleChunkFlag(): void {
  try {
    sessionStorage.removeItem(FLAG);
  } catch (error) {
    if (!(error instanceof DOMException)) throw error;
  }
}
