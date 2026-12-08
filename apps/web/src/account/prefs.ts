import { useSyncExternalStore } from "react";
import type { Digits } from "../i18n/i18n";

// The theme key is also read before first paint by theme/bootstrap.js.
const THEME_KEY = "shoutory.theme";
const DIGITS_KEY = "shoutory.digits";

export type Theme = "system" | "light" | "dark";

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch (error) {
    // Blocked or full storage: the choice holds for this page only.
    if (!(error instanceof DOMException)) throw error;
  }
}

export function readTheme(): Theme {
  const stored = read(THEME_KEY);
  return stored === "light" || stored === "dark" ? stored : "system";
}

export function setTheme(theme: Theme) {
  write(THEME_KEY, theme);
  const dark = theme === "dark" || (theme === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
}

const ZONE_KEY = "shoutory.zone";

// The browser itself says whether it knows a zone, and the name must have the shape of an IANA name, so a name in
// lower case and a bare offset such as +03:00 are not kept. The browser's answer is not compared with the name: it may
// keep an older name for the same zone (Asia/Calcutta for Asia/Kolkata). The city list of the zone picker is not read
// here: it is large, and every page would then download it.
const ZONE_NAME = /^(?:UTC|[A-Z][A-Za-z0-9_+-]*(?:\/[A-Z][A-Za-z0-9_+-]*)+)$/;
function isKnownZone(zone: string | null): zone is string {
  if (zone === null || !ZONE_NAME.test(zone)) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
}

export function readZone(): string {
  const stored = read(ZONE_KEY);
  if (isKnownZone(stored)) return stored;
  const browser = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return isKnownZone(browser) ? browser : "UTC";
}

export function setZone(zone: string) {
  write(ZONE_KEY, zone);
}

const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

function remove(key: string) {
  try {
    localStorage.removeItem(key);
  } catch (error) {
    if (!(error instanceof DOMException)) throw error;
  }
}

export const readDigits = (): Digits => (read(DIGITS_KEY) === "arab" ? "arab" : "latn");

export function setDigits(digits: Digits) {
  write(DIGITS_KEY, digits);
  notify();
}

export function useDigits(): Digits {
  return useSyncExternalStore(subscribe, readDigits);
}

// The calendar's own choices, kept on this device like the theme and the digits.
const WEEK_KEY = "shoutory.week_start";
const SHORTCUTS_KEY = "shoutory.shortcuts";
const MOVE_KEY = "shoutory.move_key";
const VIEW_KEY = "shoutory.calendar_view";

/** The person's own first day of the week (an ISO weekday), or null to follow the workspace and the language. */
export function readWeekStart(): number | null {
  const stored = Number(read(WEEK_KEY));
  return Number.isInteger(stored) && stored >= 1 && stored <= 7 ? stored : null;
}

export function setWeekStart(day: number | null) {
  if (day === null) remove(WEEK_KEY);
  else write(WEEK_KEY, String(day));
  notify();
}

export const useWeekStart = (): number | null => useSyncExternalStore(subscribe, readWeekStart);

/** Single-key shortcuts are on until the person turns them off. */
export const readShortcuts = (): boolean => read(SHORTCUTS_KEY) !== "off";

export function setShortcuts(on: boolean) {
  write(SHORTCUTS_KEY, on ? "on" : "off");
  notify();
}

export const useShortcuts = (): boolean => useSyncExternalStore(subscribe, readShortcuts);

const DEFAULT_MOVE_KEY = "m";

/** The key that starts move mode: one character, the person's own or the default. */
export function readMoveKey(): string {
  const stored = read(MOVE_KEY);
  return stored !== null && [...stored].length === 1 ? stored : DEFAULT_MOVE_KEY;
}

export function setMoveKey(key: string) {
  write(MOVE_KEY, key);
  notify();
}

export const useMoveKey = (): string => useSyncExternalStore(subscribe, readMoveKey);

export const readCalendarView = (): string | null => read(VIEW_KEY);
export const setCalendarView = (view: string) => write(VIEW_KEY, view);
