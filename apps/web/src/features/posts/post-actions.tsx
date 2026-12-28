import { Trans } from "@lingui/react/macro";
import { type ReactNode, useState } from "react";
import { Link } from "react-router";
import { useCan } from "../../shell/shell-data";
import { keepPlace } from "../../ui/keep-place";
import { DeleteButton } from "./delete-dialog";
import { accepted, EffectButton, LINK, type Place, Refusal, useEffectCall } from "./post-effects";
import type { Target } from "./post-facts";
import type { Names } from "./post-names";
import { type Done, ResolveButton } from "./resolve-dialog";

function CancelButton({ place, target }: { place: Place; target: Target }) {
  const call = useEffectCall(
    place,
    (post) => post(accepted, `/api/v1/workspaces/${place.ws}/operations/${target.operation?.id}/cancel`, {}),
    <Trans id="posts.result.cancelled">Cancelled. Nothing was posted.</Trans>,
  );
  return (
    <div className="flex flex-col items-start gap-2">
      <EffectButton call={call} testId="action-cancel">
        <Trans id="posts.action.cancel">Cancel</Trans>
      </EffectButton>
      <span className="text-sm text-text-muted">
        <Trans id="posts.action.cancel_until">You can cancel until sending starts.</Trans>
      </span>
      {call.failure ? <Refusal error={call.failure} place={place} /> : null}
    </div>
  );
}

function UnscheduleButton({ place, target }: { place: Place; target: Target }) {
  const call = useEffectCall(
    place,
    (post) =>
      post(accepted, `/api/v1/workspaces/${place.ws}/posts/${place.postId}/unschedule`, {
        variant_ids: [target.variant_id],
      }),
    <Trans id="posts.result.unscheduled">Unscheduled. It is a draft again.</Trans>,
  );
  return (
    <div className="flex flex-col items-start gap-3">
      <EffectButton call={call} testId="action-unschedule">
        <Trans id="posts.action.unschedule">Unschedule</Trans>
      </EffectButton>
      {call.failure ? <Refusal error={call.failure} place={place} /> : null}
    </div>
  );
}

interface ReleaseProps {
  readonly place: Place;
  readonly waits: boolean;
  readonly unapprovable: boolean;
}

// A release covers every held channel of the post: what was approved goes out at its time.
function ReleaseButton({ place, waits, unapprovable }: ReleaseProps) {
  const call = useEffectCall(
    place,
    (post) => post(accepted, `/api/v1/workspaces/${place.ws}/posts/${place.postId}/release`, {}),
    waits && unapprovable ? (
      <Trans id="posts.meaning.no_approver">
        It will not go out. Ask an owner or admin to check the approval policy, then send it again.
      </Trans>
    ) : waits ? (
      <Trans id="posts.result.released_waiting">
        The hold is released. The post goes out at its time once it is approved.
      </Trans>
    ) : (
      <Trans id="posts.result.released">The hold is released. The post goes out at its time.</Trans>
    ),
  );
  return (
    <div className="flex flex-col items-start gap-3">
      <EffectButton call={call} testId="action-release">
        <Trans id="posts.action.release">Release the hold</Trans>
      </EffectButton>
      {call.failure ? <Refusal error={call.failure} place={place} /> : null}
    </div>
  );
}

const SEND_AGAIN = <Trans id="posts.action.send_for_approval_again">Send for approval again</Trans>;

// The one stored time of the channels that wait; none where they differ or it has passed.
function sharedTime(waiting: readonly Target[]) {
  const [first] = waiting;
  const same = waiting.every(
    (one) =>
      one.local_due === first?.local_due &&
      one.due_tz === first?.due_tz &&
      one.due_disambiguation === first?.due_disambiguation,
  );
  if (!first?.local_due || !first.due_at || !same || Date.parse(first.due_at) <= Date.now()) return null;
  const fold = first.due_disambiguation;
  return {
    local_due: first.local_due,
    due_tz: first.due_tz,
    ...(fold === "earlier" || fold === "later" ? { fold } : {}),
  };
}

function SendAgainButton({ place, body }: { place: Place; body: Record<string, unknown> }) {
  const call = useEffectCall(place, (post) =>
    post(accepted, `/api/v1/workspaces/${place.ws}/posts/${place.postId}/schedule`, body, {
      headers: { "If-Match": `"${place.version}"` },
    }),
  );
  return (
    <div className="flex flex-col items-start gap-3">
      <EffectButton call={call} testId="action-send-again">
        {SEND_AGAIN}
      </EffectButton>
      {call.failure ? <Refusal error={call.failure} place={place} /> : null}
    </div>
  );
}

/** Asks again for the approval nobody could give, at the stored time; any other time is chosen in the composer. */
export function SendAgain({ place, targets }: { place: Place; targets: readonly Target[] }) {
  const manages = useCan(place.ws, "settings.manage");
  const waiting = targets.filter(
    (one) => one.schedule_state === "needs_approval" && one.actions.includes("schedule"),
  );
  const time = sharedTime(waiting);
  return (
    <div className="flex flex-wrap items-start gap-3">
      {waiting.length === 0 ? null : time === null ? (
        <Link
          to={`/w/${place.ws}/posts/${place.postId}/edit`}
          data-testid="action-send-again"
          className={LINK}
        >
          {SEND_AGAIN}
        </Link>
      ) : (
        <SendAgainButton
          place={place}
          body={{ ...time, variant_ids: waiting.map((one) => one.variant_id) }}
        />
      )}
      {manages ? (
        <Link to={`/w/${place.ws}/settings/approval-policy`} className={LINK}>
          <Trans id="posts.note.policy">Open the approval policy</Trans>
        </Link>
      ) : null}
    </div>
  );
}

const COMPOSER_LINKS: Readonly<Record<string, ReactNode>> = {
  edit: <Trans id="posts.action.edit">Edit</Trans>,
  schedule: <Trans id="posts.action.schedule">Schedule</Trans>,
  publish_now: <Trans id="posts.action.publish_now">Publish now</Trans>,
};

interface Props {
  place: Place;
  target: Target;
  named: Names;
  /** The parts of a thread, the first included: what a delete removes from the platform. */
  parts: number;
  /** The post waits for an approval that nobody can give. */
  unapprovable?: boolean;
}

/** The buttons of one target, exactly the ones the server listed for it. */
export function TargetActions({ place, target, named, parts, unapprovable = false }: Props) {
  const [resolved, setResolved] = useState<Done | null>(null);
  const [deleting, setDeleting] = useState(false);
  const listed = (name: string) => target.actions.includes(name);
  return (
    <div data-testid="target-actions" className="flex flex-wrap items-start gap-3">
      {listed("release") ? (
        <ReleaseButton
          place={place}
          waits={target.schedule_state === "needs_approval"}
          unapprovable={unapprovable}
        />
      ) : null}
      {Object.keys(COMPOSER_LINKS).map((name) =>
        listed(name) ? (
          <Link
            key={name}
            to={`/w/${place.ws}/posts/${place.postId}/edit`}
            data-testid={`action-${name}`}
            className={LINK}
          >
            {COMPOSER_LINKS[name]}
          </Link>
        ) : null,
      )}
      {listed("unschedule") ? <UnscheduleButton place={place} target={target} /> : null}
      {listed("cancel") && target.operation !== null ? <CancelButton place={place} target={target} /> : null}
      {listed("resolve") || resolved !== null ? (
        <div ref={keepPlace} className="contents">
          <ResolveButton place={place} target={target} named={named} done={resolved} onDone={setResolved} />
        </div>
      ) : null}
      {listed("delete") || deleting ? (
        <DeleteButton
          place={place}
          target={target}
          named={named}
          parts={parts}
          open={deleting}
          onOpenChange={setDeleting}
        />
      ) : null}
    </div>
  );
}
