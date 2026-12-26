import { Trans } from "@lingui/react/macro";
import { useState } from "react";
import { Link } from "react-router";
import { Button } from "../../ui/button";
import { Dialog } from "../../ui/dialog";
import type { CalendarItem } from "./calendar-data";
import { CalendarCard, LINK } from "./card";
import { canMove, useMoveReason } from "./move-reason";
import { RescheduleForm, type Start } from "./reschedule-form";

/** The reschedule form on its own, opened by a drop on the grid that did not work: the dropped time, and why. */
export function RescheduleDialog({
  workspace,
  item,
  start,
  onClose,
  onMoved,
}: {
  workspace: string;
  item: CalendarItem;
  start: Start;
  onClose: () => void;
  onMoved: () => void;
}) {
  return (
    <Dialog
      title={<Trans id="calendar.reschedule.title">Move to another time</Trans>}
      isOpen
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <RescheduleForm
        workspace={workspace}
        item={item}
        start={start}
        onCancel={onClose}
        onDone={() => {
          onMoved();
          onClose();
        }}
      />
    </Dialog>
  );
}

/** A click on an empty cell: the ways to use that time, a new post at it or a slot of a queue. */
export function EmptySlotView({
  workspace,
  slot,
  onClose,
}: {
  workspace: string;
  /** The instant a new post would be planned at; null when the cell is in the past. */
  slot: string | null;
  onClose: () => void;
}) {
  return (
    <Dialog
      title={<Trans id="calendar.empty_slot.title">Free time</Trans>}
      isOpen
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <div className="flex flex-wrap items-center gap-4" data-testid="empty-slot-view">
        <Link
          data-testid="empty-slot-new"
          className={LINK}
          to={`/w/${workspace}/posts/new${slot === null ? "" : `?date=${encodeURIComponent(slot)}`}`}
        >
          <Trans id="calendar.new_here">New post here</Trans>
        </Link>
        <Link data-testid="empty-slot-queue" className={LINK} to={`/w/${workspace}/queues`}>
          <Trans id="calendar.add_slot">Add queue slot</Trans>
        </Link>
      </div>
    </Dialog>
  );
}

/**
 * One scheduled target in a modal on every width: its card, why it cannot be moved when it cannot, and the ways on. The
 * server's list of actions decides which buttons there are; Cancel and Resolve are on the post's own page.
 */
export function QuickView({
  workspace,
  item,
  channel,
  provider,
  reconnect,
  zone,
  at,
  onClose,
  onMoved,
}: {
  workspace: string;
  item: CalendarItem;
  channel: string;
  provider: string;
  reconnect: boolean;
  zone: string;
  at: Date | undefined;
  onClose: () => void;
  onMoved: () => void;
}) {
  const [moving, setMoving] = useState(false);
  // A person whose role has no move is told nothing: the server gave no reason, and a missing button needs none.
  const said = useMoveReason(item);
  const reason = item.move_reason !== null || item.actions.includes("move") ? said : null;
  const post = `/w/${workspace}/posts/${item.post_id}`;
  return (
    <Dialog
      title={
        moving ? (
          <Trans id="calendar.reschedule.title">Move to another time</Trans>
        ) : (
          <Trans id="calendar.quick.title">Scheduled post</Trans>
        )
      }
      isOpen
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      {moving ? (
        <RescheduleForm
          workspace={workspace}
          item={item}
          onCancel={() => setMoving(false)}
          onDone={() => {
            onMoved();
            onClose();
          }}
        />
      ) : (
        <div className="flex flex-col gap-4" data-testid="quick-view">
          <CalendarCard
            item={item}
            channel={channel}
            provider={provider}
            reconnect={reconnect}
            zone={zone}
            at={at}
          />
          {reason === null ? null : (
            <p data-testid="quick-move-reason" className="text-sm">
              {reason}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-4">
            {canMove(item) ? (
              <Button data-testid="quick-reschedule" onPress={() => setMoving(true)}>
                <Trans id="calendar.reschedule">Reschedule</Trans>
              </Button>
            ) : null}
            <Link data-testid="quick-open" className={LINK} to={post}>
              <Trans id="calendar.quick.open">Open the post</Trans>
            </Link>
            {item.actions.includes("cancel") ? (
              <Link data-testid="quick-cancel" className={LINK} to={post}>
                <Trans id="calendar.quick.cancel">Cancel it on the post page</Trans>
              </Link>
            ) : null}
            {item.actions.includes("resolve") ? (
              <Link data-testid="quick-resolve" className={LINK} to={post}>
                <Trans id="calendar.quick.resolve">Resolve it on the post page</Trans>
              </Link>
            ) : null}
          </div>
        </div>
      )}
    </Dialog>
  );
}
