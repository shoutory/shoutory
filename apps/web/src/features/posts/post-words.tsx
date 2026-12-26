import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import type { ReactNode } from "react";
import type { ApiError } from "../../http/client";
import { formatNumber } from "../../i18n/i18n";
import { DirText } from "../../ui/dir-text";
import { LocalizedDateTime, LocalizedNumber, useFormatPrefs } from "../../ui/localized";
import { type EvidenceLine, type Headline, type HeadlineKey, safeLink, type WordKey } from "./post-facts";

/** The language of a target beside its channel; a target with no language shows nothing. */
export function LocaleTag({ locale }: { locale: string | null }) {
  if (locale === null) return null;
  return (
    <>
      {" "}
      <span data-testid="target-locale" className="text-text-muted">
        <DirText dir="ltr" lang={locale}>
          {locale}
        </DirText>
      </span>
    </>
  );
}

const PAUSE_REASONS = [
  "quota",
  "entitlement",
  "provider_cooldown",
  "capability_withdrawn",
  "api_sunset",
  "channel_disabled",
];

/** The reason of a pause in words; a code the page has no word for gives no reason, never the code. */
export function usePauseReason(code: string | null | undefined, provider: string): ReactNode {
  const { t } = useLingui();
  if (code === null || code === undefined || !PAUSE_REASONS.includes(code)) return null;
  const words: Record<string, string> = {
    quota: t({ id: "posts.pause.quota", message: "quota reached" }),
    entitlement: t({ id: "posts.pause.entitlement", message: "plan limit" }),
    provider_cooldown: t({ id: "posts.pause.cooldown", message: `${provider} cooldown` }),
    capability_withdrawn: t({ id: "posts.pause.withdrawn", message: `this type was removed by ${provider}` }),
    api_sunset: t({ id: "posts.pause.sunset", message: "the API version expired" }),
    channel_disabled: t({ id: "posts.pause.disabled", message: "the channel is turned off" }),
  };
  return words[code];
}

interface WordContext {
  readonly provider: string;
  readonly channel: string;
  readonly pauseReason?: ReactNode;
}

type LabelProps = { word: WordKey } & WordContext;

/** The label of one target: the status words of the spec, one per ledger state, outcome and presence. */
export function TargetLabel(props: LabelProps) {
  return (
    waitingLabel(props) ??
    checkLabel(props) ??
    endLabel(props) ?? <Trans id="posts.target.unknown">Status not available</Trans>
  );
}

function waitingLabel({ word, provider, pauseReason }: LabelProps): ReactNode {
  const platform = <DirText>{provider}</DirText>;
  switch (word) {
    case "draft":
      return <Trans id="posts.target.draft">Draft</Trans>;
    case "pending":
      return <Trans id="posts.target.pending">Waiting for its time</Trans>;
    case "waiting_turn":
      return <Trans id="posts.target.waiting_turn">Waiting its turn</Trans>;
    case "on_hold":
      return <Trans id="posts.target.on_hold">On hold by the client</Trans>;
    case "held_restore":
      return <Trans id="posts.target.held_restore">Held after a restore</Trans>;
    case "awaiting_approval":
      return <Trans id="posts.target.awaiting_approval">Waiting for approval</Trans>;
    case "claimed":
      return <Trans id="posts.target.claimed">Getting ready</Trans>;
    case "processing":
      return <Trans id="posts.target.processing">{platform} is preparing the media</Trans>;
    case "dispatching":
      return <Trans id="posts.target.dispatching">Sending</Trans>;
    case "provider_accepted":
      return <Trans id="posts.target.accepted">Accepted by {platform}, finishing</Trans>;
    case "retry_wait":
      return <Trans id="posts.target.retry_wait">Will retry</Trans>;
    case "paused":
      return pauseReason ? (
        <Trans id="posts.target.paused_reason">Paused: {pauseReason}</Trans>
      ) : (
        <Trans id="posts.target.paused">Paused</Trans>
      );
    default:
      return null;
  }
}

function checkLabel({ word, provider, channel }: LabelProps): ReactNode {
  const platform = <DirText>{provider}</DirText>;
  const place = <DirText>{channel}</DirText>;
  switch (word) {
    case "blocked_reconnect":
      return <Trans id="posts.target.held">Held: reconnect {place}</Trans>;
    case "unknown_external_state":
      return <Trans id="posts.target.checking">Checking whether it was posted</Trans>;
    case "reconciling":
      return <Trans id="posts.target.reconciling">Checking {platform} now</Trans>;
    case "needs_human":
      return <Trans id="posts.target.needs_check">Needs your check</Trans>;
    case "needs_human_past_due":
      return <Trans id="posts.target.past_due">Nothing was posted; its time passed</Trans>;
    case "unverified":
      return <Trans id="posts.target.unverified">Could not be confirmed</Trans>;
    default:
      return null;
  }
}

function endLabel({ word, provider }: LabelProps): ReactNode {
  const platform = <DirText>{provider}</DirText>;
  switch (word) {
    case "published":
      return <Trans id="posts.target.published">Published</Trans>;
    case "published_draft_delivered":
      return <Trans id="posts.target.draft_delivered">Delivered as a draft on {platform}</Trans>;
    case "published_scheduled":
      return <Trans id="posts.target.scheduled_there">Scheduled on {platform}, not live yet</Trans>;
    case "failed":
      return <Trans id="posts.target.failed">Failed</Trans>;
    case "cancelled":
      return <Trans id="posts.target.cancelled">Cancelled</Trans>;
    case "missed":
      return <Trans id="posts.target.missed">Missed</Trans>;
    case "superseded_after_unknown_outcome":
      return <Trans id="posts.target.replaced">Replaced after an unclear result</Trans>;
    case "edit_pending":
      return <Trans id="posts.target.edit_pending">Applying your edit</Trans>;
    case "edit_failed":
      return <Trans id="posts.target.edit_failed">Edit not applied</Trans>;
    case "removal_pending":
      return <Trans id="posts.target.removal_pending">Removing from {platform}</Trans>;
    case "removed_at_provider":
      return <Trans id="posts.target.removed">Removed from {platform}</Trans>;
    case "removal_unknown":
      return <Trans id="posts.target.removal_unknown">We could not confirm it was removed</Trans>;
    case "removal_reported":
      return <Trans id="posts.target.removal_reported">You confirmed it was removed</Trans>;
    default:
      return null;
  }
}

/** A channel that will send an older text than the post now holds says so beside its word. */
export function UnscheduledMark({ shown }: { shown: boolean | undefined }) {
  return shown ? (
    <span data-testid="unscheduled-mark" className="block text-sm font-medium">
      <Trans id="posts.unscheduled_change">A newer change is not scheduled yet</Trans>
    </span>
  ) : null;
}

/** The headline of a post: Published only when every counted target is a live post. */
export function HeadlineWord({ headline }: { headline: Headline }) {
  const words: Record<HeadlineKey, ReactNode> = {
    needs_attention: <Trans id="posts.headline.needs_attention">Needs attention</Trans>,
    publishing: <Trans id="posts.headline.publishing">Publishing</Trans>,
    scheduled: <Trans id="posts.headline.scheduled">Scheduled</Trans>,
    published: <Trans id="posts.headline.published">Published</Trans>,
    published_not_live: (
      <Trans id="posts.headline.not_live">
        Published, <LocalizedNumber value={headline.k} /> not live
      </Trans>
    ),
    partially_published: <Trans id="posts.headline.partly">Partly published</Trans>,
    failed: <Trans id="posts.headline.failed">Failed</Trans>,
    missed: <Trans id="posts.headline.missed">Missed</Trans>,
    removing: <Trans id="posts.headline.removing">Removing</Trans>,
    removed: <Trans id="posts.headline.removed">Removed</Trans>,
    draft: <Trans id="posts.headline.draft">Draft</Trans>,
    in_review: <Trans id="posts.headline.in_review">In review</Trans>,
    changes_requested: <Trans id="posts.headline.changes_requested">Changes requested</Trans>,
    rejected: <Trans id="approval.state.rejected">Rejected</Trans>,
    no_approver: <Trans id="posts.headline.no_approver">Nobody can approve this post</Trans>,
    approved: <Trans id="posts.headline.approved">Approved</Trans>,
    archived: <Trans id="posts.headline.archived">Archived</Trans>,
    unknown: <Trans id="posts.headline.unknown">Status not available</Trans>,
  };
  return words[headline.key];
}

/** "{n} of {m} published", with the not-live count when some are not live. */
export function Summary({ headline }: { headline: Headline }) {
  const n = <LocalizedNumber value={headline.n} />;
  const m = <LocalizedNumber value={headline.m} />;
  if (headline.k > 0) {
    return (
      <Trans id="posts.summary_not_live">
        {n} of {m} published, <LocalizedNumber value={headline.k} /> not live
      </Trans>
    );
  }
  return (
    <Trans id="posts.summary">
      {n} of {m} published
    </Trans>
  );
}

/** The sentence under the headline; the count line is `Summary`. */
export function HeadlineMeaning({ headline }: { headline: Headline }) {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  const need = formatNumber(headline.x, prefs);
  switch (headline.key) {
    case "needs_attention":
      return t({
        id: "posts.meaning.need_you",
        message: plural(headline.x, {
          one: "1 needs you.",
          other: `${need} need you.`,
        }),
      });
    case "scheduled":
      return (
        <Trans id="posts.meaning.waiting">
          <LocalizedNumber value={headline.waiting} /> waiting
        </Trans>
      );
    case "published":
      return <Trans id="posts.meaning.live">Live on every channel</Trans>;
    case "partially_published":
      return (
        <Trans id="posts.meaning.did_not_go">
          <LocalizedNumber value={headline.f} /> did not go out
        </Trans>
      );
    default:
      return <HeadlineNote headline={headline} />;
  }
}

function HeadlineNote({ headline }: { headline: Headline }) {
  switch (headline.key) {
    case "publishing":
      return <Trans id="posts.meaning.publishing">Being sent now</Trans>;
    case "failed":
      return <Trans id="posts.meaning.failed">Nothing was posted</Trans>;
    case "missed":
      return <Trans id="posts.meaning.headline_missed">Its time passed and we never send late</Trans>;
    case "removing":
      return <Trans id="posts.meaning.removing">Being removed from the channel</Trans>;
    case "removed":
      return <Trans id="posts.meaning.removed">Removed from every channel</Trans>;
    case "draft":
      return <Trans id="posts.meaning.draft">Not scheduled yet</Trans>;
    case "no_approver":
      return (
        <Trans id="posts.meaning.no_approver">
          It will not go out. Ask an owner or admin to check the approval policy, then send it again.
        </Trans>
      );
    default:
      return null;
  }
}

interface MeaningContext extends WordContext {
  readonly dueAt: Date | null;
  readonly zone: string;
  readonly deadline: Date | null;
  readonly partIndex: number;
  readonly effect: string | null;
  readonly reason: string | null;
  /** The operation's kind. */
  readonly kind: string | null;
  /** When the answer was read; a due time before it is no longer a time to come. */
  readonly readAt?: Date;
  /** The target waits for an approval that nobody can give. */
  readonly unapprovable?: boolean;
}
type MeaningProps = { word: WordKey } & MeaningContext;

/** The one line under a target's word. A fact the answer does not carry is left out, never invented. */
export function TargetMeaning(props: MeaningProps) {
  return progressMeaning(props) ?? attentionMeaning(props) ?? endMeaning(props);
}

// A post that is held can stay `pending` past its time.
function PendingMeaning({ dueAt, zone, readAt }: MeaningProps) {
  if (dueAt === null) return null;
  return readAt !== undefined && dueAt < readAt ? (
    <Trans id="posts.row.was_due">
      Was due <LocalizedDateTime value={dueAt} timeZone={zone} />
    </Trans>
  ) : (
    <Trans id="posts.meaning.pending">
      Goes out <LocalizedDateTime value={dueAt} timeZone={zone} />
    </Trans>
  );
}

function progressMeaning(props: MeaningProps): ReactNode {
  const { word, provider, dueAt, zone, unapprovable } = props;
  const platform = <DirText>{provider}</DirText>;
  switch (word) {
    case "draft":
      return <Trans id="posts.meaning.draft">Not scheduled yet</Trans>;
    case "pending":
      return <PendingMeaning {...props} />;
    case "waiting_turn":
      return dueAt === null ? null : (
        <Trans id="posts.meaning.waiting_turn">
          It was due <LocalizedDateTime value={dueAt} timeZone={zone} /> and is waiting its turn.
        </Trans>
      );
    case "awaiting_approval":
      if (unapprovable)
        return <Trans id="posts.target.no_approver">Will not go out: nobody can approve it</Trans>;
      return dueAt === null ? null : (
        <Trans id="posts.meaning.awaiting_approval">
          Goes out <LocalizedDateTime value={dueAt} timeZone={zone} /> once approved
        </Trans>
      );
    case "claimed":
      return <Trans id="posts.meaning.claimed">Preparing to send</Trans>;
    case "processing":
      return <Trans id="posts.meaning.processing">Not posted yet; this usually takes a few minutes</Trans>;
    case "dispatching":
      return <Trans id="posts.meaning.dispatching">Being sent to {platform}</Trans>;
    case "provider_accepted":
      return (
        <Trans id="posts.meaning.accepted">
          {platform} is finishing it; a post may still appear or fail; we are confirming
        </Trans>
      );
    case "retry_wait":
      return <Trans id="posts.meaning.retry_wait">Nothing was posted yet.</Trans>;
    case "paused":
      return <Trans id="posts.meaning.paused">We will continue when the cause is gone</Trans>;
    default:
      return null;
  }
}

function attentionMeaning({ word, provider, channel, deadline, zone, reason }: MeaningProps): ReactNode {
  if (word === "needs_human" && reason === "restored") {
    return (
      <Trans id="posts.meaning.restored">
        A backup was restored, so we cannot tell whether this was posted.
      </Trans>
    );
  }
  switch (word) {
    case "blocked_reconnect":
      return deadline === null ? (
        <Trans id="posts.meaning.held_no_date">
          Reconnect the channel; after the deadline this becomes a draft
        </Trans>
      ) : (
        <Trans id="posts.meaning.held">
          Reconnect by <LocalizedDateTime value={deadline} timeZone={zone} />; after that this becomes a draft
        </Trans>
      );
    case "unknown_external_state":
      return (
        <Trans id="posts.meaning.checking">
          We are checking. To avoid a duplicate we have not posted again.
        </Trans>
      );
    case "reconciling":
      return <Trans id="posts.meaning.reconciling">We are reading the channel to confirm</Trans>;
    case "needs_human":
      return (
        <Trans id="posts.meaning.needs_check">
          We could not confirm this. To avoid a duplicate we have not posted again
        </Trans>
      );
    case "needs_human_past_due":
      return (
        <Trans id="posts.meaning.past_due">
          <DirText>{channel}</DirText> was disconnected when this was due. Posting now would be late
        </Trans>
      );
    case "unverified":
      return (
        <Trans id="posts.meaning.unverified">
          We stopped checking; it still blocks new posts to this channel
        </Trans>
      );
    case "removal_unknown":
      return (
        <Trans id="posts.meaning.removal_unknown">
          Open <DirText>{provider}</DirText> to check, then confirm what you found.
        </Trans>
      );
    default:
      return null;
  }
}

function endMeaning({ word, provider, channel, partIndex, effect, reason, kind }: MeaningProps): ReactNode {
  const platform = <DirText>{provider}</DirText>;
  const place = <DirText>{channel}</DirText>;
  switch (word) {
    case "published_draft_delivered":
      return <Trans id="posts.meaning.draft_delivered">Finish posting there</Trans>;
    case "published_scheduled":
      return (
        <Trans id="posts.meaning.scheduled_there">
          Nothing is wrong; {platform} will publish it at that time and we will confirm
        </Trans>
      );
    case "failed":
      if (reason === "media_rejected") {
        return (
          <Trans id="posts.meaning.failed_file">
            {platform} did not accept a file of this post, so nothing was posted to {place}
          </Trans>
        );
      }
      // A duplicate posts the whole post again, so it is never advised once a part is out, nor for a removal.
      if (reason === "worker_stopped" && kind === "publish" && partIndex === 0) {
        return (
          <Trans id="posts.meaning.failed_stopped">
            Nothing was posted. Publishing stopped three times while this post was being prepared. Duplicate
            it, and change its files if it has any.
          </Trans>
        );
      }
      return <FailedMeaning place={place} partIndex={partIndex} effect={effect} />;
    case "cancelled":
      return <Trans id="posts.meaning.cancelled">It was cancelled before anything was sent</Trans>;
    case "missed":
      if (reason === "media_copy_failed") {
        return (
          <Trans id="posts.meaning.missed_copy">
            A picture could not be made small enough for {place}, so nothing was posted
          </Trans>
        );
      }
      if (reason === "provider_not_accepting") {
        return (
          <Trans id="posts.meaning.not_accepted">
            {platform} did not accept it before its time passed, so nothing was posted to {place}
          </Trans>
        );
      }
      return <Trans id="posts.meaning.missed">Its time passed; we never send late</Trans>;
    case "superseded_after_unknown_outcome":
      return (
        <Trans id="posts.meaning.replaced">
          We no longer look for the first post: look at the channel, and delete one if both are there
        </Trans>
      );
    default:
      return editMeaning(word, platform);
  }
}

function editMeaning(word: WordKey, platform: ReactNode): ReactNode {
  switch (word) {
    case "edit_pending":
      return (
        <Trans id="posts.meaning.edit_pending">
          The change is being sent to {platform}. The live post may still show the old text.
        </Trans>
      );
    case "edit_failed":
      return (
        <Trans id="posts.meaning.edit_failed">
          The change was not applied. The post may still show the earlier text.
        </Trans>
      );
    case "removal_pending":
      return (
        <Trans id="posts.meaning.removal_pending">Asked {platform} to remove it. We are confirming.</Trans>
      );
    case "removed_at_provider":
      return <Trans id="posts.meaning.removed_there">It is no longer on {platform}.</Trans>;
    case "removal_reported":
      return <Trans id="posts.meaning.removal_reported">You told us it was removed.</Trans>;
    default:
      return null;
  }
}

function FailedMeaning({
  place,
  partIndex,
  effect,
}: {
  place: ReactNode;
  partIndex: number;
  effect: string | null;
}) {
  if (partIndex > 0) {
    return (
      <Trans id="posts.meaning.failed_part">
        Parts 1 to <LocalizedNumber value={partIndex} /> are live; part{" "}
        <LocalizedNumber value={partIndex + 1} /> was not posted
      </Trans>
    );
  }
  if (effect === "none") {
    return <Trans id="posts.meaning.failed_none">Nothing was posted to {place}</Trans>;
  }
  return <Trans id="posts.meaning.failed_other">We could not post to {place}</Trans>;
}

export function EvidenceWords({ line, provider }: { line: EvidenceLine; provider: string }) {
  if (line === "you") return <Trans id="posts.evidence.you">Confirmed by you</Trans>;
  if (line === "confirmed") return <Trans id="posts.evidence.confirmed">Confirmed</Trans>;
  if (line === "waiting") return <Trans id="posts.evidence.waiting">Sent, waiting to confirm</Trans>;
  if (line === "sent") return <Trans id="posts.evidence.sent">Sent</Trans>;
  return (
    <Trans id="posts.evidence.accepted">
      Sent, <DirText>{provider}</DirText> accepted it
    </Trans>
  );
}

// The refusals that come from a hold.
function holdWords(reason: string | undefined): { what: ReactNode; meaning: ReactNode } | undefined {
  switch (reason) {
    case "held_by_restore":
      return {
        what: <Trans id="posts.refused.restore.what">This post is held after a restore</Trans>,
        meaning: (
          <Trans id="posts.refused.restore.meaning">
            Check the channel, then say on the post page whether it was posted. Nothing was changed.
          </Trans>
        ),
      };
    case "held_by_client":
      return {
        what: <Trans id="posts.refused.held.what">A client put this post on hold</Trans>,
        meaning: (
          <Trans id="posts.refused.held.meaning">
            Release the hold on the post page, or schedule the post again. Nothing was changed.
          </Trans>
        ),
      };
    case "held_has_changes":
      return {
        what: (
          <Trans id="posts.refused.held_changed.what">The post changed after the client approved it</Trans>
        ),
        meaning: (
          <Trans id="posts.refused.held_changed.meaning">
            Schedule the post again so the change can be approved. Nothing was changed.
          </Trans>
        ),
      };
    case "pick_new_time":
      return {
        what: (
          <Trans id="posts.refused.pick_time.what">This post needs a new time before it can go out.</Trans>
        ),
        meaning: (
          <Trans id="posts.refused.pick_time.meaning">
            Pick a new time and schedule the post again. Nothing was changed.
          </Trans>
        ),
      };
    default:
      return undefined;
  }
}

// The refusals of a write to a post that have words of their own, by the reason the server gives.
function reasonWords(reason: string | undefined): { what: ReactNode; meaning: ReactNode } | undefined {
  switch (reason) {
    case "post_in_flight":
      return {
        what: <Trans id="posts.refused.in_flight.what">This channel is being posted right now</Trans>,
        meaning: (
          <Trans id="posts.refused.in_flight.meaning">
            Wait until it finishes, then try again. Nothing was changed.
          </Trans>
        ),
      };
    case "use_edit":
      return {
        what: <Trans id="composer.refused.use_edit.what">This post is already live</Trans>,
        meaning: (
          <Trans id="composer.refused.use_edit.meaning">
            Changing it here would not change what people see.
          </Trans>
        ),
      };
    case "variant_has_history":
      return {
        what: <Trans id="composer.refused.history.what">A channel already has a posting record</Trans>,
        meaning: (
          <Trans id="composer.refused.history.meaning">
            Remove it from the post with Delete instead, so the record stays clear.
          </Trans>
        ),
      };
    case "post_archived":
      return {
        what: <Trans id="composer.refused.archived.what">This post is archived</Trans>,
        meaning: <Trans id="composer.refused.archived.meaning">Restore it to make changes.</Trans>,
      };
    case "post_removed":
      return {
        what: <Trans id="posts.refused.removed.what">The first post was removed</Trans>,
        meaning: (
          <Trans id="posts.refused.removed.meaning">
            The rest of the thread was not posted. Nothing was changed. To send the rest, copy its text into a
            new post.
          </Trans>
        ),
      };
    case "already_published":
      return {
        what: <Trans id="posts.refused.published.what">This was already published</Trans>,
        meaning: (
          <Trans id="posts.refused.published.meaning">
            An earlier send was confirmed, so it was not sent again. Open the post to see it. Nothing was
            changed.
          </Trans>
        ),
      };
    case "no_channel_left":
      return {
        what: <Trans id="posts.refused.no_channel.what">No channel of this post can take a copy</Trans>,
        meaning: (
          <Trans id="posts.refused.no_channel.meaning">
            Every channel is turned off or disconnected. Reconnect one, then copy again. Nothing was made.
          </Trans>
        ),
      };
    default:
      return contentWords(reason) ?? approvalWords(reason);
  }
}

// The refusals about something the post uses: a channel, a file, the network's edit window.
function contentWords(reason: string | undefined): { what: ReactNode; meaning: ReactNode } | undefined {
  switch (reason) {
    case "channel_not_connected":
      return {
        what: <Trans id="composer.refused.channel.what">A channel needs to be reconnected</Trans>,
        meaning: (
          <Trans id="composer.refused.channel.meaning">
            Reconnect it or take it out of this post. Nothing was scheduled.
          </Trans>
        ),
      };
    case "media_preparing":
      return {
        what: <Trans id="posts.refused.preparing.what">A picture is still being prepared</Trans>,
        meaning: (
          <Trans id="posts.refused.preparing.meaning">Try again in a moment. Nothing was changed.</Trans>
        ),
      };
    case "media_unavailable":
      return {
        what: <Trans id="composer.refused.media.what">A file cannot be used</Trans>,
        meaning: (
          <Trans id="composer.refused.media.meaning">
            Remove it or choose another. Nothing was scheduled.
          </Trans>
        ),
      };
    case "edit_window_closed":
      return {
        what: <Trans id="composer.refused.window.what">The time for editing this post has ended</Trans>,
        meaning: (
          <Trans id="composer.refused.window.meaning">
            The network no longer lets this post be edited. Make a copy instead.
          </Trans>
        ),
      };
    default:
      return undefined;
  }
}

// The refusals that come from an approval policy when a post is scheduled, published or moved.
function approvalWords(reason: string | undefined): { what: ReactNode; meaning: ReactNode } | undefined {
  switch (reason) {
    case "no_eligible_approver":
      return {
        what: <Trans id="composer.refused.no_approver.what">No one else can approve this post</Trans>,
        meaning: (
          <Trans id="composer.refused.no_approver.meaning">
            The approval policy has no approver besides whoever wrote this post or sent it for approval. Add
            another approver in the approval policy, then try again. Nothing was scheduled.
          </Trans>
        ),
      };
    case "request_already_open":
      return {
        what: (
          <Trans id="composer.refused.request_open.what">This post is already waiting for approval</Trans>
        ),
        meaning: (
          <Trans id="composer.refused.request_open.meaning">
            Another request for it is open. Reload to see its state. Withdraw it, or have it decided, then try
            again. Nothing was changed.
          </Trans>
        ),
      };
    case "no_approval_policy":
      return {
        what: <Trans id="composer.refused.no_policy.what">Approval is not turned on</Trans>,
        meaning: (
          <Trans id="composer.refused.no_policy.meaning">
            This workspace has no approval steps any more. Reload, then try again without approval. Nothing
            was changed.
          </Trans>
        ),
      };
    case "not_asked":
      return {
        what: <Trans id="composer.refused.not_asked.what">This request was already cancelled.</Trans>,
        meaning: <Trans id="composer.refused.not_asked.meaning">Nothing was changed.</Trans>,
      };
    case "approval_whole_post":
      return {
        what: <Trans id="composer.refused.whole.what">Approval is asked for the whole post</Trans>,
        meaning: (
          <Trans id="composer.refused.whole.meaning">
            A channel that is still to go out was left out. Choose every one of them, then try again. Nothing
            was changed.
          </Trans>
        ),
      };
    default:
      return undefined;
  }
}

/** The words of a refused save that has words of its own; a refused file is said with its name instead. */
export const savedRefusalWords = (reason: string | undefined) =>
  reason === "media_unavailable" ? undefined : reasonWords(reason);

/** What a refused write says: what happened and what it means for the post, never the server's own words. */
export function refusalWords(error: ApiError): { what: ReactNode; meaning: ReactNode } {
  const known = holdWords(error.details?.reason) ?? reasonWords(error.details?.reason);
  if (known) return known;
  if (error.details?.reason === "not_requester") {
    return {
      what: (
        <Trans id="board.refused.not_requester.what">
          Only the person who asked for the request can do this
        </Trans>
      ),
      meaning: (
        <Trans id="board.refused.not_requester.meaning">
          An Owner or an Admin can too. The post is as it was. Nothing was changed.
        </Trans>
      ),
    };
  }
  if (error.state === "forbidden") {
    return {
      what: <Trans id="posts.refused.forbidden.what">You cannot do this</Trans>,
      meaning: (
        <Trans id="posts.refused.forbidden.meaning">
          Only the author of the post, an admin or the owner can. Nothing was changed.
        </Trans>
      ),
    };
  }
  if (error.status === 409 || error.status === 412 || error.status === 428) {
    return {
      what: <Trans id="posts.refused.moved.what">This post changed while you were looking</Trans>,
      meaning: (
        <Trans id="posts.refused.moved.meaning">
          The page now shows the latest state. Check it, then try again. Nothing was changed.
        </Trans>
      ),
    };
  }
  return {
    what: <Trans id="posts.refused.failed.what">We could not do that</Trans>,
    meaning: <Trans id="posts.refused.failed.meaning">Nothing was changed. Try again.</Trans>,
  };
}

/** The words for a save held back by a waiting change, for the places that otherwise say only that they failed. */
export const openRequestWords = (error: ApiError) =>
  error.details?.reason === "request_already_open" ? refusalWords(error) : undefined;

/** The stored address of a post: a link only for http and https, text for anything else. */
export function PostLink({ address, provider }: { address: string; provider: string }) {
  const href = safeLink(address);
  if (href === null) {
    return (
      <span data-testid="target-link">
        <DirText>{address}</DirText>
      </span>
    );
  }
  return (
    <a
      data-testid="target-link"
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="min-h-6 pointer-coarse:min-h-11 text-link underline"
    >
      <Trans id="posts.link.open">
        Open the post on <DirText>{provider}</DirText> (opens in a new tab)
      </Trans>
    </a>
  );
}

export const HeldQueueWords = () => (
  <Trans id="posts.hold.queue_paused">
    Queue paused. This post stays Scheduled and will not publish until the queue is resumed.
  </Trans>
);

export const HeldRestoreWords = ({ channel, resolves }: { channel: string; resolves: boolean }) =>
  !resolves ? (
    <Trans id="posts.hold.restore_waiting">Held after a restore until an admin checks it.</Trans>
  ) : channel === "" ? (
    <Trans id="posts.hold.restore_unnamed">Held after a restore. Check the channel first.</Trans>
  ) : (
    <Trans id="posts.hold.restore">
      Held after a restore. Check <DirText>{channel}</DirText> first.
    </Trans>
  );

export const HeldClientWords = () => (
  <Trans id="posts.hold.client">
    A client put this post on hold. It is not sent until someone releases it.
  </Trans>
);

export const OverBudgetWords = () => (
  <Trans id="posts.hold.over_budget">
    Over the daily limit of the agent that wrote it. An Owner or an Admin has to allow it before it publishes.
  </Trans>
);

export const HeldMediaWords = () => (
  <Trans id="posts.hold.media">
    Waiting for its media. A file is still being prepared or was not accepted; check the files of this post.
  </Trans>
);
