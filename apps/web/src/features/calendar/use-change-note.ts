import { useEffect, useRef, useState } from "react";
import type { CalendarItem } from "./calendar-data";

const ANNOUNCED_MS = 5_000;
const keyOf = (item: CalendarItem) => `${item.state}|${item.due_at}`;

/**
 * How many of the posts on screen changed between one answer and the next of the same read (added, taken away, moved or
 * changed state), for a polite announcement. A different range or filter is a new screen, not a change, and an answer
 * that is the same announces nothing.
 */
export function useChangeCount(
  items: readonly CalendarItem[],
  answered: Date | null,
  read: string | null,
): number {
  const before = useRef<{ read: string | null; seen: Map<string, string> } | null>(null);
  const [changed, setChanged] = useState(0);
  useEffect(() => {
    if (answered === null) return;
    const seen = new Map(items.map((item) => [item.variant_id, keyOf(item)]));
    const was = before.current;
    before.current = { read, seen };
    if (was === null || was.read !== read) return;
    const ids = new Set([...was.seen.keys(), ...seen.keys()]);
    const count = [...ids].filter((id) => was.seen.get(id) !== seen.get(id)).length;
    if (count === 0) return;
    setChanged(count);
    // Cleared after the announcement, so the same change is announced again when it happens again.
    const clear = setTimeout(() => setChanged(0), ANNOUNCED_MS);
    return () => clearTimeout(clear);
  }, [items, answered, read]);
  return changed;
}
