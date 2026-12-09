import { resolveLocal } from "@shoutory/core/time";
import { useEffect, useState } from "react";
import { type FormatPrefs, formatDate } from "../i18n/i18n";
import { cityOf } from "./zone-picker";

// The time module needs `Temporal`; a browser without it gets the polyfill, loaded on first use and never otherwise.
export async function ensureTemporal(): Promise<void> {
  if (!("Temporal" in globalThis)) await import("temporal-polyfill/global");
}

// True once `Temporal` is there; a failed load reaches the router's error page. A component that mounts after the
// library arrived starts ready, so it does not draw once without what the library gives it and again a tick later.
export function useTemporal(): boolean {
  const [ready, setReady] = useState(() => "Temporal" in globalThis);
  const [failure, setFailure] = useState<unknown>(null);
  useEffect(() => {
    ensureTemporal().then(() => setReady(true), setFailure);
  }, []);
  if (failure !== null) throw failure;
  return ready;
}

const clock = (zone: string, instant: string, prefs: FormatPrefs): string =>
  formatDate(new Date(instant), prefs, zone, { hourCycle: "h23", hour: "2-digit", minute: "2-digit" });

/**
 * The same moment as a wall time in the post's zone and in the viewer's, named by city: "11:00 Cairo, 10:00 Berlin".
 * Null while the time cannot be resolved (a gap, an unchosen fold, text that is not a time): the field says why.
 */
export function zonePair(
  local: string,
  postZone: string,
  viewerZone: string,
  fold: string,
  prefs: FormatPrefs,
): string | null {
  if (postZone === viewerZone) return null;
  const answer = resolveLocal(local, postZone, {
    user: fold === "earlier" || fold === "later" ? fold : null,
  });
  if (!answer.ok) return null;
  const names = [postZone, viewerZone].map(
    (zone) => `${clock(zone, answer.instant, prefs)} ${cityOf(zone, prefs.locale)}`,
  );
  return names.join(prefs.locale === "ar" ? "، " : ", ");
}
