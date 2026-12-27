import { Trans } from "@lingui/react/macro";
import { useState } from "react";
import { readZone } from "../../account/prefs";
import { SubmitButton } from "../../auth/auth-frame";
import { Button } from "../../ui/button";
import { Dialog } from "../../ui/dialog";
import { DirText } from "../../ui/dir-text";
import { browserKnowsZone } from "../../zones/known-zone";
import { wallClock } from "../../zones/wall-clock";
import { scheduledSchema } from "../composer/publish-calls";
import { ResetPrompt } from "../composer/reset-prompt";
import { problemOf, ScheduleField } from "../composer/schedule-field";
import { type Place, Refusal, useEffectCall } from "./post-effects";
import type { Target } from "./post-facts";

export interface NewTimeProps {
  place: Place;
  target: Target;
  channel: string;
  /** Moving the post ends an approval, which is then asked for again. */
  covered: boolean;
}

// The time being chosen and the call that saves it for this one channel. A change takes back what the last press said.
function useNewTime({ place, target, covered }: NewTimeProps, close: () => void) {
  const [time, setTime] = useState({ zone: target.due_tz ?? readZone(), local: "", fold: "" });
  const [passed, setPassed] = useState(false);
  const [asked, setAsked] = useState(false);
  const call = useEffectCall(
    place,
    async (post) => {
      const path = `/api/v1/workspaces/${place.ws}/posts/${place.postId}/schedule`;
      const body = {
        local_due: time.local,
        due_tz: time.zone,
        variant_ids: [target.variant_id],
        confirm_hold_release: true,
        ...(time.fold === "" ? {} : { fold: time.fold }),
      };
      const headers = { "If-Match": `"${place.version}"` };
      const { outcome } = await post(scheduledSchema, path, body, { headers });
      place.say(
        outcome === "needs_approval" ? (
          <Trans id="posts.resolve.done.approval_at_time">
            Sent for approval. It goes out at the new time once approved.
          </Trans>
        ) : (
          <Trans id="posts.resolve.done.reschedule">Rescheduled.</Trans>
        ),
      );
    },
    undefined,
    close,
  );
  const edit = (change: Partial<typeof time>) => {
    setTime((now) => ({ ...now, ...change }));
    setPassed(false);
    setAsked(false);
    call.reset();
  };
  const submit = () => {
    if (call.pending || !browserKnowsZone(time.zone)) return;
    if (time.local === "" || time.local <= wallClock(time.zone, new Date())) return setPassed(true);
    if (covered && !asked) return setAsked(true);
    void call.run();
  };
  const problem = problemOf(passed, call.failure?.details?.reason ?? "");
  return { time, problem, asked, call, edit, submit, takeBack: () => setAsked(false) };
}

function NewTimeForm(props: NewTimeProps & { onClose: () => void }) {
  const { place, target, onClose } = props;
  const channel = <DirText>{props.channel}</DirText>;
  const t = useNewTime(props, onClose);
  return (
    <form
      data-testid="restore-new-time"
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        t.submit();
      }}
    >
      <p>
        <Trans id="restore.look_first">Look at {channel} first.</Trans>
      </p>
      {target.client_held === true ? (
        <p>
          <Trans id="restore.client_held">
            A client put this post on hold too. Saving the new time lifts it.
          </Trans>
        </p>
      ) : null}
      <ScheduleField
        zone={t.time.zone}
        onZone={(zone) => t.edit({ zone })}
        value={t.time.local}
        onChange={(local) => t.edit({ local, fold: "" })}
        problem={t.problem}
        fold={t.time.fold}
        onFold={(fold) => t.edit({ fold })}
        hint={null}
      />
      {t.asked ? <ResetPrompt onCancel={t.takeBack} /> : null}
      {t.call.failure && t.problem === null ? <Refusal error={t.call.failure} place={place} /> : null}
      <div className="flex flex-wrap gap-3">
        <SubmitButton pending={t.call.pending} online={t.call.online} testId="restore-save">
          <Trans id="calendar.reschedule.save">Save the new time</Trans>
        </SubmitButton>
        <Button data-testid="restore-cancel" onPress={onClose}>
          <Trans id="posts.action.cancel">Cancel</Trans>
        </Button>
      </div>
    </form>
  );
}

/** "It was not posted" for a channel that can take a new time: the time is chosen here and only this channel named. */
export function NewTime(props: NewTimeProps) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button data-testid="restore-not-posted" onPress={() => setOpen(true)}>
        <Trans id="restore.not_posted">It was not posted</Trans>
      </Button>
      <Dialog isOpen={open} onOpenChange={setOpen} title={<DirText>{props.channel}</DirText>}>
        <NewTimeForm {...props} onClose={() => setOpen(false)} />
      </Dialog>
    </>
  );
}
