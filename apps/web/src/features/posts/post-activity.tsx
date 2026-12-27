import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { readZone } from "../../account/prefs";
import { DirText } from "../../ui/dir-text";
import { LocalizedDateTime } from "../../ui/localized";
import type { Activity, ActivityEntry } from "./post-facts";

const ACTIONS: Record<ActivityEntry["action"], MessageDescriptor> = {
  "post.created": msg({ id: "activity.post_created", message: "Created the post" }),
  "post.edited": msg({ id: "activity.post_edited", message: "Edited the post" }),
  "post.scheduled": msg({ id: "activity.post_scheduled", message: "Scheduled the post" }),
  "post.publish_now": msg({ id: "activity.post_publish_now", message: "Asked to publish now" }),
  "post.queued": msg({ id: "activity.post_queued", message: "Added the post to a queue" }),
  "post.unscheduled": msg({ id: "activity.post_unscheduled", message: "Removed the schedule" }),
  "post.rescheduled": msg({ id: "activity.post_rescheduled", message: "Moved the schedule" }),
  "post.discarded": msg({ id: "activity.post_discarded", message: "Discarded the post" }),
  "post.resumed": msg({ id: "activity.post_resumed", message: "Resumed the unpublished parts" }),
  "post.edit_requested": msg({
    id: "activity.post_edit_requested",
    message: "Asked to edit the published post",
  }),
  "post.delete_requested": msg({
    id: "activity.post_delete_requested",
    message: "Asked to delete the published post",
  }),
  "post.held": msg({ id: "activity.post_held", message: "Put the post on hold" }),
  "post.released": msg({ id: "activity.post_released", message: "Released the hold" }),
  "post.went_out": msg({ id: "activity.post_went_out", message: "Recorded that the post had gone out" }),
  "approval.requested": msg({ id: "activity.approval_requested", message: "Sent the post for approval" }),
  "approval.decided": msg({ id: "activity.approval_decided", message: "Decided on the post" }),
  "approval.undone": msg({ id: "activity.approval_undone", message: "Undid a decision" }),
  "approval.withdrawn": msg({ id: "activity.approval_withdrawn", message: "Withdrew the approval request" }),
  "approval.ask_cancelled": msg({
    id: "activity.approval_ask_cancelled",
    message: "Cancelled a request to approve",
  }),
  "operation.cancelled": msg({ id: "activity.operation_cancelled", message: "Cancelled publishing" }),
  "operation.resolved": msg({ id: "activity.operation_resolved", message: "Settled an unconfirmed result" }),
};

const DECISIONS: Record<NonNullable<ActivityEntry["decision"]>, MessageDescriptor> = {
  approve: msg({ id: "activity.decision.approve", message: "Approved the post" }),
  request_changes: msg({ id: "activity.decision.request_changes", message: "Asked for changes" }),
  reject: msg({ id: "activity.decision.reject", message: "Rejected the post" }),
};

const RESOLVED: Readonly<Record<string, MessageDescriptor>> = {
  attest_published: msg({ id: "activity.resolved.attest_published", message: "Said the post had gone out" }),
  attest_not_executed: msg({
    id: "activity.resolved.attest_not_executed",
    message: "Said the post had not gone out",
  }),
  supersede: msg({ id: "activity.resolved.supersede", message: "Replaced a send that was not confirmed" }),
  dismiss: msg({ id: "activity.resolved.dismiss", message: "Closed a send that was not confirmed" }),
  publish_late: msg({ id: "activity.resolved.publish_late", message: "Chose to post it late" }),
  reschedule: msg({ id: "activity.resolved.reschedule", message: "Gave a missed send a new time" }),
  drop: msg({ id: "activity.resolved.drop", message: "Chose not to send it" }),
  confirm_removed: msg({ id: "activity.resolved.confirm_removed", message: "Confirmed it was removed" }),
};

function wordsOf(entry: ActivityEntry): MessageDescriptor {
  if (entry.decision !== undefined) return DECISIONS[entry.decision];
  const resolved = entry.resolution === undefined ? undefined : RESOLVED[entry.resolution];
  return resolved ?? ACTIONS[entry.action];
}

// The words for an actor that has no name to show.
const NAMELESS: Record<ActivityEntry["actor"]["type"], MessageDescriptor> = {
  member: msg({ id: "activity.actor.member", message: "Removed member" }),
  client: msg({ id: "activity.actor.client", message: "Client" }),
  api_key: msg({ id: "activity.actor.key_or_app", message: "Removed key or app" }),
  app: msg({ id: "activity.actor.key_or_app", message: "Removed key or app" }),
  removed: msg({ id: "activity.actor.key_or_app", message: "Removed key or app" }),
};

function Entry({ entry }: { entry: ActivityEntry }) {
  const { i18n } = useLingui();
  const words = wordsOf(entry);
  const member = entry.handed_by?.name ?? i18n._(NAMELESS.member);
  return (
    <li data-testid="activity-entry" className="flex flex-col border-s-2 border-border ps-3 text-sm">
      <span className="font-medium">{i18n._(words)}</span>
      <span>
        <DirText>{entry.actor.name ?? i18n._(NAMELESS[entry.actor.type])}</DirText>
      </span>
      {entry.handed_by ? (
        <span>
          <Trans id="activity.handed">
            through a link <DirText>{member}</DirText> handed over
          </Trans>
        </span>
      ) : null}
      <span className="text-text-muted">
        <LocalizedDateTime value={new Date(entry.at)} timeZone={readZone()} />
      </span>
    </li>
  );
}

/** Who did what to the post, newest first, as the server answers it. */
export function PostActivity({ activity }: { activity: Activity }) {
  return (
    <section data-testid="post-activity" className="flex flex-col gap-3">
      <h2 className="font-heading text-xl">
        <Trans id="activity.title">Activity</Trans>
      </h2>
      {activity.older_removed ? (
        <p className="text-sm text-text-muted">
          <Trans id="activity.older_removed">Older entries were removed.</Trans>
        </p>
      ) : null}
      {activity.has_more ? (
        <p className="text-sm text-text-muted">
          <Trans id="activity.has_more">
            This post has more than twenty entries. Shown are its creation and the latest nineteen.
          </Trans>
        </p>
      ) : null}
      <ol className="flex flex-col gap-3">
        {activity.entries.map((entry, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: entries have no id, and the list is replaced whole.
          <Entry key={index} entry={entry} />
        ))}
      </ol>
    </section>
  );
}
