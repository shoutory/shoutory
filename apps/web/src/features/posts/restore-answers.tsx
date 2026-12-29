import { Trans } from "@lingui/react/macro";
import type { ReactNode } from "react";
import { z } from "zod";
import { useStepUp } from "../../auth/step-up";
import { useCan } from "../../shell/shell-data";
import { accepted, EffectButton, type Place, Refusal, useEffectCall } from "./post-effects";
import type { Target } from "./post-facts";
import { NewTime, type NewTimeProps } from "./restore-new-time";

interface Props {
  place: Place;
  target: Target;
}

function Answer({ impact, children }: { impact: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col items-start gap-2">
      {children}
      <span className="text-sm text-text-muted">{impact}</span>
    </div>
  );
}

function Posted({ place, target }: Props) {
  const stepUp = useStepUp();
  const path = `/api/v1/workspaces/${place.ws}/posts/${place.postId}/restore-hold/went-out`;
  const call = useEffectCall(
    place,
    (post) => stepUp(() => post(accepted, path, { variant_id: target.variant_id })),
    <Trans id="posts.resolve.done.published">Recorded as published. It shows as confirmed by you.</Trans>,
  );
  return (
    <Answer impact={<Trans id="restore.posted_impact">It is recorded as published. Nothing is sent.</Trans>}>
      <EffectButton call={call} testId="restore-posted">
        <Trans id="restore.posted">It was posted</Trans>
      </EffectButton>
      {call.failure ? <Refusal error={call.failure} place={place} /> : null}
    </Answer>
  );
}

const resumed = z.object({ outcome: z.literal("resumed") });

// A thread with parts out cannot take a new time: what is left of it is what gets sent.
function Resume({ place, target }: Props) {
  const call = useEffectCall(place, async (post) => {
    const path = `/api/v1/workspaces/${place.ws}/posts/${place.postId}/resume`;
    // Naming the language is how a person says they looked and this one has not gone out.
    const body = { channel_id: target.channel_id, variant_id: target.variant_id };
    await post(resumed, path, body);
    place.say(<Trans id="restore.resumed">The rest of the thread is being posted.</Trans>);
  });
  return (
    <Answer impact={<Trans id="restore.resume_impact">The rest of the thread is posted now.</Trans>}>
      <EffectButton call={call} testId="restore-not-posted">
        <Trans id="restore.not_posted">It was not posted</Trans>
      </EffectButton>
      {call.failure ? <Refusal error={call.failure} place={place} /> : null}
    </Answer>
  );
}

/**
 * The two answers for a post a restore holds, when no unclear send is left for the resolve dialog to settle. A post
 * that only may have gone out early keeps its time, so it can only be said to have been posted.
 */
export function RestoreAnswers({ place, target, channel, covered }: NewTimeProps) {
  const may = useCan(place.ws, "publish.resolve");
  if (may && target.may_have_gone_out === true) return <Posted place={place} target={target} />;
  if (!may || target.hold_reason !== "held_restore" || target.actions.includes("resolve")) return null;
  const notPosted = target.actions.includes("schedule") ? (
    <Answer impact={<Trans id="restore.new_time_impact">Pick a new time for it.</Trans>}>
      <NewTime place={place} target={target} channel={channel} covered={covered} />
    </Answer>
  ) : target.published_at === null ? null : (
    <Resume place={place} target={target} />
  );
  return (
    <div className="flex flex-wrap items-start gap-3">
      <Posted place={place} target={target} />
      {notPosted}
    </div>
  );
}
