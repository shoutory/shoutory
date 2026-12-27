import type { I18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react";
import { type RefObject, useEffect, useRef, useState } from "react";
import { Temporal } from "temporal-polyfill";
import { useMoveKey, useShortcuts } from "../../account/prefs";
import { ApiError, keyedPost } from "../../http/client";
import { type FormatPrefs, formatDate } from "../../i18n/i18n";
import { useFormatPrefs } from "../../ui/localized";
import { wallClock } from "../../zones/wall-clock";
import { cityOf } from "../../zones/zone-picker";
import type { CalendarItem } from "./calendar-data";
import { keyDelta, shiftLocal } from "./move-mode";
import { canMove, moveReasonWords } from "./move-reason";
import { ASKS_FIRST, rescheduleCall } from "./schedule-call";
import { matchesShortcut } from "./shortcut-match";

const PAST = msg({ id: "calendar.move.past", message: "That time has passed. Choose a later day." });
const CANCELLED = msg({
  id: "calendar.move.cancelled",
  message: "Move cancelled. The post stays where it was.",
});

// The target of a move in progress: the item and the wall time in its own zone, the time of day kept.
export interface Move {
  readonly item: CalendarItem;
  readonly local: string;
}

interface Live {
  move: Move | null;
  byId: ReadonlyMap<string, CalendarItem>;
  rtl: boolean;
  prefs: FormatPrefs;
  enabled: boolean;
  key: string;
}

// What a key press can change: the state of the move and the words said about it.
interface Ctx {
  live: RefObject<Live>;
  // Messages that carry values are written to the catalog by hand, so they are read with their values here.
  i18n: I18n;
  post: ReturnType<typeof keyedPost>;
  workspace: string;
  onMoved: () => void;
  setMove: (move: Move | null) => void;
  say: (text: string) => void;
  setFailure: (error: ApiError | null) => void;
  setBlocked: (variant: string | null) => void;
  onConfirm: (item: CalendarItem, when: { local: string; zone: string; reason?: string }) => void;
}

// The item of the focused element: only an element inside the grid counts, so a key pressed elsewhere is not a move.
const variantOf = (element: Element | null): string | null => {
  if (element?.closest('[data-testid="calendar-grid"]') == null) return null;
  const card = element.querySelector("[data-variant]") ?? element.closest("[data-variant]");
  return card?.getAttribute("data-variant") ?? null;
};

export function whenOf(move: Move, prefs: FormatPrefs): string {
  const zone = move.item.due_tz;
  const at = new Date(Temporal.PlainDateTime.from(move.local).toZonedDateTime(zone).epochMilliseconds);
  return `${formatDate(at, prefs, zone, { dateStyle: "full", timeStyle: "short" })}, ${cityOf(zone, prefs.locale)}`;
}

// The person confirms in the form, on the time that was chosen.
function toForm(ctx: Ctx, target: Move, reason?: string) {
  const when = { local: target.local, zone: target.item.due_tz, ...(reason ? { reason } : {}) };
  ctx.onConfirm(target.item, when);
  ctx.setMove(null);
  ctx.say("");
}

async function save(ctx: Ctx, target: Move) {
  if (target.item.approval_covers) return toForm(ctx, target);
  try {
    await rescheduleCall(ctx.post, ctx.workspace, target.item, {
      local: target.local,
      zone: target.item.due_tz,
    });
    const when = whenOf(target, ctx.live.current.prefs);
    ctx.say(ctx.i18n._({ id: "calendar.move.saved", message: "Moved to {when}.", values: { when } }));
    ctx.onMoved();
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    if (error.details?.reason === ASKS_FIRST) return toForm(ctx, target, ASKS_FIRST);
    ctx.setFailure(error);
    ctx.say("");
  }
  ctx.setMove(null);
}

function step(ctx: Ctx, target: Move, days: number) {
  const local = shiftLocal(target.local, days);
  if (local <= wallClock(target.item.due_tz, new Date())) {
    ctx.say(ctx.i18n._(PAST));
    return;
  }
  const next = { item: target.item, local };
  ctx.setMove(next);
  const when = whenOf(next, ctx.live.current.prefs);
  ctx.say(
    ctx.i18n._({
      id: "calendar.move.step",
      message: "{when}. Enter saves, Escape cancels.",
      values: { when },
    }),
  );
}

function begin(ctx: Ctx, found: CalendarItem) {
  ctx.setFailure(null);
  if (!canMove(found)) {
    ctx.setBlocked(found.variant_id);
    ctx.say(ctx.i18n._(moveReasonWords(found)));
    return;
  }
  ctx.setMove({ item: found, local: found.local_due.slice(0, 16) });
  const title = found.excerpt ?? "";
  const city = cityOf(found.due_tz, ctx.live.current.prefs.locale);
  ctx.say(
    ctx.i18n._({
      id: "calendar.move.start",
      message:
        'Moving "{title}". The arrow keys choose a day, Enter saves, Escape cancels. Times are in {city} time.',
      values: { title, city },
    }),
  );
}

function cancel(ctx: Ctx) {
  ctx.setMove(null);
  ctx.say(ctx.i18n._(CANCELLED));
}

// While a move is in progress and focus is on the moving post, the arrows, Enter and Escape are its own; every other key
// passes through. A key pressed anywhere else ends the move and does its own work.
function whileMoving(ctx: Ctx, active: Move, event: KeyboardEvent) {
  if (variantOf(document.activeElement) !== active.item.variant_id) return cancel(ctx);
  const days = keyDelta(event.key, ctx.live.current.rtl);
  if (days === null && event.key !== "Enter" && event.key !== "Escape") return;
  event.preventDefault();
  event.stopImmediatePropagation();
  if (event.key === "Escape") {
    cancel(ctx);
  } else if (event.key === "Enter") {
    void save(ctx, active);
  } else if (days !== null) {
    step(ctx, active, days);
  }
}

// Focus moving off the post ends the move, so keys in the next control are never taken.
function onFocusLeave(ctx: Ctx, event: FocusEvent) {
  const moving = ctx.live.current.move;
  const target = event.target instanceof Element ? event.target : null;
  if (moving !== null && variantOf(target) !== moving.item.variant_id) cancel(ctx);
}

function onKey(ctx: Ctx, event: KeyboardEvent) {
  const { move, byId, enabled, key } = ctx.live.current;
  if (move !== null) return whileMoving(ctx, move, event);
  if (!matchesShortcut(event, key, enabled)) return;
  const found = byId.get(variantOf(document.activeElement) ?? "");
  if (found === undefined) return;
  event.preventDefault();
  begin(ctx, found);
}

// The event element of an item that cannot be moved says so to a screen reader until focus leaves it.
function useBlockedMark(blocked: string | null, clear: () => void) {
  useEffect(() => {
    if (blocked === null) return;
    const element = document.querySelector(`[data-variant="${blocked}"]`)?.closest("[tabindex]");
    element?.setAttribute("aria-disabled", "true");
    element?.addEventListener("blur", clear, { once: true });
    return () => {
      element?.removeAttribute("aria-disabled");
      element?.removeEventListener("blur", clear);
    };
  }, [blocked, clear]);
}

/**
 * Move mode, the keyboard path to a new day: the shortcut key on a focused item that may be moved starts it, the arrows
 * choose the day (mirrored on an Arabic page), Enter saves through the schedule call and Escape leaves it. Every step
 * is said in a live message that names the time zone. On an item that cannot be moved the key says why instead, and the
 * key does nothing when no item has focus.
 */
export function useMoveMode(props: {
  workspace: string;
  byId: ReadonlyMap<string, CalendarItem>;
  rtl: boolean;
  onMoved: () => void;
  onConfirm: (item: CalendarItem, when: { local: string; zone: string; reason?: string }) => void;
}) {
  const { i18n } = useLingui();
  const prefs = useFormatPrefs();
  const [post] = useState(keyedPost);
  const [move, setMove] = useState<Move | null>(null);
  const [message, say] = useState("");
  const [failure, setFailure] = useState<ApiError | null>(null);
  const [blocked, setBlocked] = useState<string | null>(null);
  useBlockedMark(blocked, () => setBlocked(null));
  const now: Live = {
    move,
    byId: props.byId,
    rtl: props.rtl,
    prefs,
    enabled: useShortcuts(),
    key: useMoveKey(),
  };
  const live = useRef(now);
  live.current = now;
  const { workspace, onMoved, onConfirm } = props;
  useEffect(() => {
    const ctx: Ctx = {
      live,
      i18n,
      post,
      workspace,
      onMoved,
      setMove,
      say,
      setFailure,
      setBlocked,
      onConfirm,
    };
    const handler = (event: KeyboardEvent) => onKey(ctx, event);
    const left = (event: FocusEvent) => onFocusLeave(ctx, event);
    document.addEventListener("keydown", handler, true);
    document.addEventListener("focusin", left);
    return () => {
      document.removeEventListener("keydown", handler, true);
      document.removeEventListener("focusin", left);
    };
  }, [i18n, post, workspace, onMoved, onConfirm]);
  // A refetch that took the post away ends the move.
  const movingId = move?.item.variant_id ?? null;
  const present = movingId !== null && props.byId.has(movingId);
  useEffect(() => {
    if (movingId !== null && !present) {
      setMove(null);
      say(i18n._(CANCELLED));
    }
  }, [movingId, present, i18n]);
  return { movingId: move?.item.variant_id ?? null, message, failure };
}
