import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import { useState } from "react";
import { ApiError, keyedPost } from "../../http/client";
import { useOnline } from "../../shell/offline-banner";
import { Button } from "../../ui/button";
import { ErrorPanel } from "../../ui/error-panel";
import { useFormatPrefs } from "../../ui/localized";
import { toasts } from "../../ui/toast";
import { browserKnowsZone } from "../../zones/known-zone";
import { wallClock } from "../../zones/wall-clock";
import { problemOf, ScheduleField } from "../composer/schedule-field";
import { refusalWords } from "../posts/post-words";
import type { CalendarItem } from "./calendar-data";
import { ASKS_FIRST, rescheduleCall } from "./schedule-call";
import { whenOf } from "./use-move-mode";

const wholeMinute = (local: string) => local.slice(0, 16);

/** A time dropped on the grid that did not work: the form opens on it, with the words for why and the next valid time. */
export interface Start {
  readonly local: string;
  readonly zone: string;
  readonly reason: string;
  readonly next: string | null;
}

// The time being chosen and the call that saves it. A time that has passed or does not exist is named at the field; any
// other refusal is kept to be shown with its reason.
function useReschedule(workspace: string, item: CalendarItem, onDone: () => void, start: Start | undefined) {
  const [local, setLocal] = useState(start?.local ?? wholeMinute(item.local_due));
  const [zone, setZone] = useState(start?.zone ?? item.due_tz);
  const [fold, setFold] = useState("");
  const [problem, setProblem] = useState<string | null>(
    start === undefined ? null : problemOf(false, start.reason),
  );
  const [failure, setFailure] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  // The server asks for posts the calendar does not mark: the next save carries the answer.
  const [asked, setAsked] = useState(start?.reason === ASKS_FIRST);
  const confirms = item.approval_covers || asked;
  const saySaved = useSaySaved(item);
  const [post] = useState(keyedPost);
  const edit = (change: () => void) => {
    change();
    setProblem(null);
    setFailure(null);
  };
  const refused = (error: unknown) => {
    if (!(error instanceof ApiError)) throw error;
    const inline = problemOf(false, error.details?.reason ?? "");
    if (error.details?.reason === ASKS_FIRST) setAsked(true);
    else if (inline === null) setFailure(error);
    else setProblem(inline);
    setBusy(false);
  };
  const save = async () => {
    if (busy || !browserKnowsZone(zone)) return;
    if (local === "" || local <= wallClock(zone, new Date())) return setProblem("passed");
    setBusy(true);
    try {
      const done = await rescheduleCall(post, workspace, item, {
        local,
        zone,
        fold,
        confirmedReset: confirms,
      });
      saySaved(local, zone, done.outcome === "needs_approval");
      onDone();
    } catch (error) {
      refused(error);
    }
  };
  return { local, zone, fold, problem, failure, busy, confirms, edit, save, setLocal, setZone, setFold };
}

// The form closes on a save, so what was done is said here, and whether the post now waits.
function useSaySaved(item: CalendarItem) {
  const { i18n } = useLingui();
  const prefs = useFormatPrefs();
  return (local: string, zone: string, waits: boolean) => {
    const values = { when: whenOf({ item: { ...item, due_tz: zone }, local }, prefs) };
    toasts.show({
      kind: "success",
      title: waits
        ? i18n._({
            id: "calendar.reschedule.waits",
            message: "Moved to {when}. It waits for approval.",
            values,
          })
        : i18n._({ id: "calendar.move.saved", message: "Moved to {when}.", values }),
    });
  };
}

/**
 * Moves one target to a new time through the schedule call, the keyboard and touch path to Reschedule. The old time stays
 * until the server answers and any refusal is shown with its reason and changes nothing.
 */
export function RescheduleForm({
  workspace,
  item,
  start,
  onDone,
  onCancel,
}: {
  workspace: string;
  item: CalendarItem;
  start?: Start;
  onDone: () => void;
  onCancel: () => void;
}) {
  const r = useReschedule(workspace, item, onDone, start);
  const words = r.failure === null ? null : refusalWords(r.failure);
  const online = useOnline();
  const { i18n } = useLingui();
  const offline = i18n._({ id: "auth.offline", message: "You are offline. This needs the server." });
  return (
    <form
      data-testid="reschedule-form"
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        void r.save();
      }}
    >
      <ScheduleField
        zone={r.zone}
        onZone={(next) => r.edit(() => r.setZone(next))}
        value={r.local}
        onChange={(next) =>
          r.edit(() => {
            r.setLocal(next);
            r.setFold("");
          })
        }
        problem={r.problem}
        fold={r.fold}
        onFold={(next) => r.edit(() => r.setFold(next))}
        hint={r.problem === "local_time_nonexistent" ? (start?.next ?? null) : null}
      />
      {r.confirms ? (
        <p data-testid="reschedule-approval-note" role="note">
          <Trans id="calendar.reschedule.approval">Moving this post will send it for approval.</Trans>
        </p>
      ) : null}
      {r.failure !== null && words !== null ? (
        <ErrorPanel error={r.failure} what={words.what} meaning={words.meaning} />
      ) : null}
      <div className="flex flex-wrap gap-3">
        <Button
          type="submit"
          data-testid="reschedule-save"
          busy={r.busy}
          {...(r.busy || !online ? { "aria-disabled": true } : {})}
          {...(online ? {} : { reason: offline })}
        >
          <Trans id="calendar.reschedule.save">Save the new time</Trans>
        </Button>
        <Button data-testid="reschedule-cancel" onPress={onCancel}>
          <Trans id="calendar.reschedule.cancel">Cancel</Trans>
        </Button>
      </div>
    </form>
  );
}
