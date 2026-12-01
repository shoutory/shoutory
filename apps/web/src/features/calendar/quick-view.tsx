import { Trans } from "@lingui/react/macro";
import { useState } from "react";
import { Link } from "react-router";
import { Button } from "../../ui/button";
import { Dialog } from "../../ui/dialog";
import type { CalendarItem } from "./calendar-data";
import { CalendarCard, LINK } from "./card";
import { canMove, useMoveReason } from "./move-reason";
import { RescheduleForm } from "./reschedule-form";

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
  onClose,
  onMoved,
}: {
  workspace: string;
  item: CalendarItem;
  channel: string;
  provider: string;
  reconnect: boolean;
  zone: string;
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
          <CalendarCard item={item} channel={channel} provider={provider} reconnect={reconnect} zone={zone} />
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
