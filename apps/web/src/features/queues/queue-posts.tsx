import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useState } from "react";
import { GridList, useDragAndDrop } from "react-aria-components";
import { useLoad } from "../../account/use-load";
import type { ApiError } from "../../http/client";
import { formatNumber } from "../../i18n/i18n";
import { ErrorPanel } from "../../ui/error-panel";
import { LoadingStatus } from "../../ui/loading-status";
import { useFormatPrefs } from "../../ui/localized";
import { type Move, movable, type Queued, type QueuedPost, queuedSchema, reorder, toSlot } from "./arrange";
import type { Queue } from "./queue-data";
import { ResetDialog, SlotDialog } from "./queue-dialogs";
import { type MoveChoice, QueuePostRow } from "./queue-post-row";
import { type Note, useArrange } from "./use-arrange";

interface Props {
  ws: string;
  queue: Queue;
  onVersion: (version: number) => void;
}

const placeOf = (posts: readonly QueuedPost[], id: string) =>
  movable(posts).findIndex((one) => one.post_id === id);

const endsOf = (posts: readonly QueuedPost[], id: string) => ({
  first: placeOf(posts, id) === 0,
  last: placeOf(posts, id) === movable(posts).length - 1,
});

// A drop lands before or after the row it is over; a post that cannot move is never carried.
function useDrop(posts: readonly QueuedPost[], move: (moves: Move[]) => void) {
  return useDragAndDrop({
    getItems: (keys) => [...keys].map((key) => ({ "text/plain": String(key) })),
    onReorder: (event) => {
      const id = String([...event.keys][0]);
      const from = placeOf(posts, id);
      const over = placeOf(posts, String(event.target.key));
      if (from < 0 || over < 0) return;
      const to = event.target.dropPosition === "after" ? over + 1 : over;
      move(reorder(posts, id, from < to ? to - 1 : to));
    },
  }).dragAndDropHooks;
}

function RefusalWords({ reason }: { reason: string | undefined }) {
  if (reason === "slot_taken")
    return <Trans id="queues.move.slot_taken">Another post took that slot. Nothing was moved.</Trans>;
  if (reason === "slot_passed")
    return <Trans id="queues.move.slot_passed">That time has passed. Nothing was moved.</Trans>;
  if (reason === "not_a_slot")
    return <Trans id="queues.move.not_a_slot">That time is not a slot of this queue any more.</Trans>;
  if (reason === "held_by_restore")
    return <Trans id="queues.move.restore">A restore holds one of these posts. Nothing was moved.</Trans>;
  if (reason === "held_by_client")
    return <Trans id="queues.move.held">A client holds one of these posts. Nothing was moved.</Trans>;
  if (reason === "post_in_flight")
    return <Trans id="queues.post.left">This post has left the queue. Change it from its own page.</Trans>;
  if (reason === "post_unknown_state") {
    return (
      <Trans id="queues.move.unknown_post">
        We cannot tell whether one of these posts was published. Resolve it on its page first.
      </Trans>
    );
  }
  return <Trans id="queues.move.refused">Nothing was moved. Try again.</Trans>;
}

function Said({ note, refused, busy }: { note: Note; refused: ApiError | null; busy: boolean }) {
  return (
    <p role="status" data-testid="queue-moved" className="text-sm">
      {busy ? <Trans id="queues.move.busy">Moving</Trans> : null}
      {refused ? <RefusalWords reason={refused.details?.reason} /> : null}
      {note === "moved" ? <Trans id="queues.move.done">Moved.</Trans> : null}
      {note === "changed" ? (
        <Trans id="queues.move.changed">This queue changed. The list shows it as it is now.</Trans>
      ) : null}
      {note === "unknown" ? (
        <Trans id="queues.move.lost">
          We could not tell whether the move was made. The list shows it as it is now.
        </Trans>
      ) : null}
    </p>
  );
}

function More({ count }: { count: number }) {
  const shown = formatNumber(count, useFormatPrefs());
  return (
    <p data-testid="queue-more" className="text-sm text-text-muted">
      <Trans id="queues.posts.more">Only the next {shown} posts are shown.</Trans>
    </p>
  );
}

const PLACE: Record<Exclude<MoveChoice, "slot">, (at: number) => number> = {
  top: () => 0,
  up: (at) => at - 1,
  down: (at) => at + 1,
};

function Arrange({
  ws,
  queue,
  data,
  show,
  refresh,
  onVersion,
}: Props & { data: Queued; show: (data: Queued) => void; refresh: () => void }) {
  const { t } = useLingui();
  const base = `/api/v1/workspaces/${ws}/queues/${queue.id}`;
  const arrange = useArrange({ path: `${base}/arrange`, data, show, refresh, onVersion });
  const [slotFor, setSlotFor] = useState<QueuedPost | null>(null);
  const hooks = useDrop(data.posts, (moves) => void arrange.move(moves));
  const choose = (post: QueuedPost, choice: MoveChoice) => {
    if (choice === "slot") return setSlotFor(post);
    const to = PLACE[choice](placeOf(data.posts, post.post_id));
    void arrange.move(reorder(data.posts, post.post_id, to));
  };
  return (
    <>
      <GridList
        aria-label={t({ id: "queues.posts.label", message: "Posts in this queue, next first" })}
        dragAndDropHooks={hooks}
        keyboardNavigationBehavior="tab"
        className="flex flex-col gap-2"
      >
        {data.posts.map((post) => (
          <QueuePostRow
            key={post.post_id}
            {...{ ws, post }}
            zone={queue.tz}
            ends={endsOf(data.posts, post.post_id)}
            busy={arrange.busy}
            onChoose={(choice) => choose(post, choice)}
          />
        ))}
      </GridList>
      {data.more ? <More count={data.posts.length} /> : null}
      <Said note={arrange.note} refused={arrange.refused} busy={arrange.busy} />
      {slotFor === null ? null : (
        <SlotDialog
          base={base}
          zone={queue.tz}
          posts={data.posts}
          post={slotFor}
          onClose={() => setSlotFor(null)}
          onChoose={(slot) => {
            setSlotFor(null);
            void arrange.move(toSlot(data.posts, slotFor.post_id, slot));
          }}
        />
      )}
      {arrange.asking === null ? null : (
        <ResetDialog
          count={arrange.asking.count}
          onClose={arrange.cancel}
          onConfirm={() => void arrange.move(arrange.asking?.moves ?? [], true)}
        />
      )}
    </>
  );
}

export function QueuePosts({ ws, queue, onVersion }: Props) {
  const posts = useLoad(queuedSchema, `/api/v1/workspaces/${ws}/queues/${queue.id}/posts`);
  const seen = posts.state.status === "done" ? posts.state.data.version : null;
  // A pause or a slot edit made on the card moves the version on, and the list with it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a change of the card's version reads again.
  useEffect(() => {
    if (seen !== null && seen < queue.version) posts.refresh();
  }, [queue.version]);
  if (posts.state.status === "loading") {
    return (
      <LoadingStatus
        shape="rows"
        label={<Trans id="queues.posts.loading">Loading the posts</Trans>}
        retry={posts.reload}
      />
    );
  }
  if (posts.state.status === "failed") {
    return (
      <ErrorPanel
        error={posts.state.error}
        what={<Trans id="queues.posts.failed.what">We could not load the posts of this queue</Trans>}
        meaning={<Trans id="queues.posts.failed.meaning">Nothing was changed. Try again.</Trans>}
        onRetry={posts.reload}
      />
    );
  }
  if (posts.state.data.posts.length === 0) {
    return (
      <p data-testid="queue-posts-empty" className="text-text-muted">
        <Trans id="queues.posts.empty">No coming posts in this queue.</Trans>
      </p>
    );
  }
  return (
    <Arrange
      {...{ ws, queue, onVersion }}
      data={posts.state.data}
      show={posts.replace}
      refresh={posts.refresh}
    />
  );
}
