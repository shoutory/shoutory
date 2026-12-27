import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { browserKnowsZone } from "../../zones/known-zone";
import { UNKNOWN_ZONE } from "../../zones/unknown-zone";
import type { CalendarItem } from "./calendar-data";

/**
 * Whether the person may move this item from the calendar: the server lists `move`, and this browser can write a time in
 * the post's zone.
 */
export const canMove = (item: CalendarItem): boolean =>
  item.actions.includes("move") && browserKnowsZone(item.due_tz);

const REASONS: Record<string, MessageDescriptor> = {
  post_published: msg({
    id: "calendar.move.published",
    message: "This post is already published, so it cannot be moved. Edit it instead.",
  }),
  post_in_flight: msg({
    id: "calendar.move.in_flight",
    message: "This post is being sent right now, so it cannot be moved.",
  }),
  post_unknown_state: msg({
    id: "calendar.move.unknown",
    message: "We could not confirm what happened to this post, so it cannot be moved.",
  }),
  held_by_restore: msg({
    id: "calendar.move.restore",
    message: "This post is held after a restore. Open it and say whether it was posted.",
  }),
  held_by_client: msg({
    id: "calendar.move.held",
    message: "A client put this post on hold. Release it or schedule it again first.",
  }),
  not_requester: msg({
    id: "board.move.not_requester",
    message:
      "Only the person who asked for the approval request, an Owner or an Admin can take this post back to draft.",
  }),
};

const DENIED = msg({ id: "calendar.move.denied", message: "You cannot move this post." });

/**
 * The words for a reason a post cannot be moved, whether the server sent it with the item or refused a move with it;
 * undefined for a reason the screen has no words for.
 */
export function reasonWords(reason: string | null | undefined): MessageDescriptor | undefined {
  // A move of a published post is refused as `use_edit`, which says the same as a published item.
  const key = reason === "use_edit" ? "post_published" : reason;
  return key === null || key === undefined ? undefined : REASONS[key];
}

/** Why an item cannot be moved, in words. A reason the screen has no words for is a plain refusal. */
export function moveReasonWords(item: CalendarItem): MessageDescriptor {
  if (item.actions.includes("move") && !browserKnowsZone(item.due_tz)) return UNKNOWN_ZONE;
  return reasonWords(item.move_reason) ?? DENIED;
}

/** The words for an item that cannot be moved; null when it can. */
export function useMoveReason(item: CalendarItem): string | null {
  const { i18n } = useLingui();
  return canMove(item) ? null : i18n._(moveReasonWords(item));
}
