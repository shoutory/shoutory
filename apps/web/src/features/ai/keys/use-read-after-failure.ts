import { useRef } from "react";

/**
 * A write that was refused, or whose answer was lost, leaves the list on screen in doubt: it is read again once the
 * dialog that tried it closes.
 */
export function useReadAfterFailure(refresh: () => void) {
  const stale = useRef(false);
  return {
    failed: () => {
      stale.current = true;
    },
    closed: () => {
      if (stale.current) refresh();
      stale.current = false;
    },
  };
}
