import { useSyncExternalStore } from "react";

/** Under 768 px: a phone, which has the bottom bar, card lists and sheets. */
export const PHONE = "(width < 48rem)";

/** From a phone to a desk: no room beside the page for the menu. */
export const TABLET = "(48rem <= width < 64rem)";

/** Whether the screen matches the query now; it follows a turned phone or a resized window. */
export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (changed) => {
      const list = window.matchMedia(query);
      list.addEventListener("change", changed);
      return () => list.removeEventListener("change", changed);
    },
    () => window.matchMedia(query).matches,
  );
}
