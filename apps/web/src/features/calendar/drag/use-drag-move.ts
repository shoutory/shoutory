import { useLingui } from "@lingui/react";
import { useState } from "react";
import { ApiError, keyedPost } from "../../../http/client";
import { useFormatPrefs } from "../../../ui/localized";
import { toasts } from "../../../ui/toast";
import type { CalendarItem } from "../calendar-data";
import type { View } from "../query-range";
import type { Start } from "../reschedule-form";
import { rescheduleCall } from "../schedule-call";
import { whenOf } from "../use-move-mode";
import { dropAllowed, droppedLocal } from "./drop-target";
import { settleDrop } from "./settle-drop";

interface Picking {
  readonly item: CalendarItem;
  readonly start: Start;
}

/**
 * Dragging a post to another day or time. The card stays where it was dropped until the server answers; a refusal puts it
 * back and says why, and a time that does not exist or happens twice puts it back and opens the form on that time.
 */
export function useDragMove(props: {
  workspace: string;
  byId: ReadonlyMap<string, CalendarItem>;
  view: View;
  zone: string;
  onMoved: () => void;
}) {
  const { i18n } = useLingui();
  const prefs = useFormatPrefs();
  const [post] = useState(keyedPost);
  const [failure, setFailure] = useState<ApiError | null>(null);
  const [picking, setPicking] = useState<Picking | null>(null);
  const { workspace, byId, view, zone, onMoved } = props;

  const onDrop = async (drop: { id: string; start: Date; revert: () => void }) => {
    const item = byId.get(drop.id);
    if (item === undefined) return drop.revert();
    setFailure(null);
    try {
      const when = droppedLocal({ view, start: drop.start, viewerZone: zone, item });
      if (item.approval_covers) {
        // The move ends the approval, so the person confirms it in the form before anything is sent.
        drop.revert();
        return setPicking({ item, start: { ...when, reason: "", next: null } });
      }
      const outcome = await settleDrop((to) => rescheduleCall(post, workspace, item, to), when);
      if (outcome.kind === "moved") {
        const text = whenOf({ item, local: when.local }, prefs);
        toasts.show({
          kind: "success",
          title: i18n._({ id: "calendar.move.saved", message: "Moved to {when}.", values: { when: text } }),
        });
        return onMoved();
      }
      drop.revert();
      if (outcome.kind === "pick") setPicking({ item, start: outcome });
      else setFailure(outcome.error);
    } catch (error) {
      // Whatever went wrong, the card goes back and the person is told that it failed; nothing is left unhandled.
      drop.revert();
      setFailure(new ApiError("invalid_response", 0, undefined, { cause: error }));
    }
  };

  return {
    onDrop,
    allowDrop: (start: Date) => dropAllowed(start, new Date()),
    failure,
    picking,
    closePicking: () => setPicking(null),
    ask: (item: CalendarItem, when: { local: string; zone: string; reason?: string }) =>
      setPicking({ item, start: { reason: "", next: null, ...when } }),
  };
}
