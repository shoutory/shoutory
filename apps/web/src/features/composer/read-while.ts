import { useEffect, useRef } from "react";

const EVERY_MS = 5000;

/** Reads again every few seconds, on a page that is seen, while something is still on its way. */
export function useReadWhile(waiting: boolean, read: () => void): void {
  const latest = useRef(read);
  latest.current = read;
  useEffect(() => {
    if (!waiting) return;
    const again = () => {
      if (!document.hidden) latest.current();
    };
    const timer = setInterval(again, EVERY_MS);
    document.addEventListener("visibilitychange", again);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", again);
    };
  }, [waiting]);
}
