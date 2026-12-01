import { useLingui } from "@lingui/react/macro";
import type { CalendarItem } from "./calendar-data";

// Until a confirm for them exists, a post an approval covers is not moved from here: the schedule call would take it out
// of review without asking.
const NEEDS_CONFIRM = new Set(["needs_approval", "approved"]);

/** Whether the person may move this item from the calendar: the server lists `move`, and no approval is in the way. */
export const canMove = (item: CalendarItem): boolean =>
  item.actions.includes("move") && !NEEDS_CONFIRM.has(item.state);

type Say = ReturnType<typeof useLingui>["t"];

/**
 * The words for a reason a post cannot be moved, whether the server sent it with the item or refused a move with it;
 * undefined for a reason the screen has no words for.
 */
export function reasonWords(reason: string | null | undefined, t: Say): string | undefined {
  const words: Record<string, string> = {
    post_published: t({
      id: "calendar.move.published",
      message: "This post is already published, so it cannot be moved. Edit it instead.",
    }),
    post_in_flight: t({
      id: "calendar.move.in_flight",
      message: "This post is being sent right now, so it cannot be moved.",
    }),
    post_unknown_state: t({
      id: "calendar.move.unknown",
      message: "We could not confirm what happened to this post, so it cannot be moved.",
    }),
  };
  // A move of a published post is refused as `use_edit`, which says the same as a published item.
  const key = reason === "use_edit" ? "post_published" : reason;
  return key === null || key === undefined ? undefined : words[key];
}

/** Why an item cannot be moved, in words. A reason the screen has no words for is a plain refusal. */
export function moveReasonWords(item: CalendarItem, t: Say): string {
  const known = reasonWords(item.move_reason, t);
  if (known !== undefined) return known;
  if (NEEDS_CONFIRM.has(item.state)) {
    return t({
      id: "calendar.move.approval",
      message: "This post needs approval, so it cannot be moved from here.",
    });
  }
  return t({ id: "calendar.move.denied", message: "You cannot move this post." });
}

/** The words for an item that cannot be moved; null when it can. */
export function useMoveReason(item: CalendarItem): string | null {
  const { t } = useLingui();
  return canMove(item) ? null : moveReasonWords(item, t);
}
