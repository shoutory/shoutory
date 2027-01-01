import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { type ReactNode, useState } from "react";
import { useParams } from "react-router";
import { z } from "zod";
import { readZone } from "../../account/prefs";
import { useLoad } from "../../account/use-load";
import { ApiError, keyedPost, request } from "../../http/client";
import { formatDate, formatNumber } from "../../i18n/i18n";
import { NotFoundPage } from "../../pages/system-pages";
import { useOnline } from "../../shell/offline-banner";
import { isUnknownWorkspace, useCanEditPosts, useShellData } from "../../shell/shell-data";
import { Button } from "../../ui/button";
import { Dialog } from "../../ui/dialog";
import { DirText, isolate } from "../../ui/dir-text";
import { EmptyState } from "../../ui/empty-state";
import { ErrorPanel } from "../../ui/error-panel";
import { keepPlace } from "../../ui/keep-place";
import { LoadingStatus } from "../../ui/loading-status";
import { DATE_CELL, useFormatPrefs } from "../../ui/localized";
import { AddFeed } from "./rss-add";
import { type Feed, feedList, feedSchema } from "./rss-data";
import { Destination, QueueDialog, type Queues, queueList } from "./rss-queue";
import { QueueCounts } from "./rss-read";

// The workspace's feeds: what each one is, what it posts to and what its last read said, in words that come only from the
// server's last fetch. A viewer reads; a member with posts.edit also adds, pauses, resumes and deletes.
function Status({ feed }: { feed: Feed }) {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  const failed = feed.last_counts?.failed ?? 0;
  const shown = formatNumber(failed, prefs);
  const words: Record<string, string> = {
    ok: t({ id: "rss.status.ok", message: "Read normally" }),
    not_modified: t({ id: "rss.status.not_modified", message: "Unchanged since the last read" }),
    address_not_allowed: t({ id: "rss.status.address", message: "This address is not allowed" }),
    too_large: t({ id: "rss.status.too_large", message: "The feed is too large" }),
    error_status: t({ id: "rss.status.error_status", message: "The site answered with an error" }),
    encoded_reply: t({ id: "rss.status.encoded", message: "The site sent a form we do not read" }),
    not_a_feed: t({ id: "rss.status.not_a_feed", message: "The address no longer gives a feed" }),
    fetch_failed: t({ id: "rss.status.unreachable", message: "The site could not be reached" }),
  };
  if (feed.pause_reason === "channels_unavailable") {
    return (
      <Trans id="rss.status.channels_unavailable">
        Paused: none of its channels is connected. Reconnect one, then resume.
      </Trans>
    );
  }
  if (feed.pause_reason === "author_unavailable") {
    return (
      <Trans id="rss.status.author_unavailable">
        Paused: the member who added it can no longer edit posts. Resume it as a member who can.
      </Trans>
    );
  }
  if (!feed.active) return <Trans id="rss.status.paused">Paused by a member</Trans>;
  const base = feed.last_status === null ? null : (words[feed.last_status] ?? null);
  if (feed.last_status === null) return <Trans id="rss.status.waiting">Not read yet</Trans>;
  return (
    <>
      {base ?? <Trans id="rss.status.unknown">The last read did not finish</Trans>}
      {failed > 0 ? (
        <>
          {" "}
          {t({
            id: "rss.status.partial",
            message: plural(failed, {
              one: "1 item could not be made into a draft.",
              other: `${shown} items could not be made into drafts.`,
            }),
          })}
        </>
      ) : null}
    </>
  );
}

function Counts({ feed }: { feed: Feed }) {
  const prefs = useFormatPrefs();
  if (feed.last_counts === null) return null;
  const { queued, drafts = {} } = feed.last_counts;
  if (queued !== undefined) return <QueueCounts queued={queued} drafts={drafts} />;
  const made = formatNumber(feed.last_counts.created, prefs);
  const listed = formatNumber(feed.last_counts.listed, prefs);
  return (
    <p className="text-sm text-text-muted" data-testid="rss-counts">
      <Trans id="rss.counts">
        {made} drafts made of {listed} items listed
      </Trans>
    </p>
  );
}

function When({ at }: { at: string | null }) {
  const prefs = useFormatPrefs();
  if (at === null) return <Trans id="rss.never">Never</Trans>;
  return (
    <time dateTime={at}>
      {formatDate(new Date(at), prefs, readZone(), {
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        timeZoneName: "short",
      })}
    </time>
  );
}

function Confirm({
  title,
  body,
  confirm,
  busy,
  refused,
  onClose,
  onConfirm,
  testId,
  danger = false,
}: {
  danger?: boolean;
  title: ReactNode;
  body: ReactNode;
  confirm: ReactNode;
  busy: boolean;
  refused: ApiError | null;
  onClose: () => void;
  onConfirm: () => void;
  testId: string;
}) {
  const { t } = useLingui();
  const online = useOnline();
  return (
    <Dialog isOpen role="alertdialog" locked={busy} onOpenChange={(open) => !open && onClose()} title={title}>
      <div className="flex flex-col gap-3" data-testid={`${testId}-dialog`}>
        <p data-testid={`${testId}-impact`}>{body}</p>
        {refused === null ? null : (
          <ErrorPanel
            focusOnMount
            error={refused}
            what={<Trans id="rss.change.failed">We could not change this feed</Trans>}
          />
        )}
        <div className="flex flex-wrap justify-end gap-3">
          <Button onPress={onClose} aria-disabled={busy}>
            <Trans id="rss.confirm.cancel">Cancel</Trans>
          </Button>
          <Button
            rank={danger ? "danger" : "primary"}
            data-testid={`${testId}-confirm`}
            busy={busy}
            aria-disabled={!online || busy}
            {...(online
              ? {}
              : { reason: t({ id: "auth.offline", message: "You are offline. This needs the server." }) })}
            onPress={onConfirm}
          >
            {confirm}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

type Asking = { feed: Feed; kind: "pause" | "delete" } | null;

function useChange(workspace: string, onDone: (feed: Feed | null, id: string) => void) {
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<ApiError | null>(null);
  const [post] = useState(keyedPost);
  const run = async (feed: Feed, kind: "pause" | "resume" | "delete"): Promise<boolean> => {
    setBusy(true);
    setRefused(null);
    const path = `/api/v1/workspaces/${workspace}/rss-feeds/${feed.id}`;
    try {
      if (kind === "delete") {
        await request(z.undefined(), path, { method: "DELETE", envelope: false });
        onDone(null, feed.id);
      } else {
        onDone(
          await post(
            feedSchema,
            path,
            { expected_version: feed.version, active: kind === "resume" },
            { method: "PATCH" },
          ),
          feed.id,
        );
      }
      setBusy(false);
      return true;
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setRefused(error);
      setBusy(false);
      return false;
    }
  };
  return { busy, refused, run, clear: () => setRefused(null) };
}

function FeedRow({
  feed,
  canEdit,
  queues,
  onQueue,
  onAsk,
  onResume,
  resuming,
}: {
  feed: Feed;
  canEdit: boolean;
  queues: Queues;
  onQueue: () => void;
  onAsk: (kind: "pause" | "delete") => void;
  onResume: () => void;
  resuming: boolean;
}) {
  const { t } = useLingui();
  const online = useOnline();
  const every = formatNumber(feed.interval_minutes, useFormatPrefs());
  const name = isolate(feed.url);
  const locked = canEdit
    ? {}
    : {
        "aria-disabled": true as const,
        reason: t({ id: "rss.read_only", message: "You can read feeds but cannot change them." }),
      };
  const offline = online
    ? {}
    : {
        "aria-disabled": true as const,
        reason: t({ id: "auth.offline", message: "You are offline. This needs the server." }),
      };
  return (
    <tr ref={keepPlace} data-testid="rss-row" data-feed={feed.id} className="border-t border-border">
      <td className="align-top py-3 pe-4">
        <span className="block max-w-80 break-words">
          <DirText dir="ltr">{feed.url}</DirText>
        </span>
        <p className="text-sm text-text-muted">
          <Trans id="rss.every">Every {every} minutes</Trans>
        </p>
      </td>
      <td className="align-top py-3 pe-4">
        {feed.channels.map((channel) => (
          <div key={channel.id}>
            <DirText>{channel.name}</DirText>
          </div>
        ))}
        <p className="my-2 text-sm text-text-muted" data-testid="rss-destination">
          <Destination feed={feed} queues={queues} />
        </p>
        <Button
          data-testid="rss-queue-change"
          aria-label={t({ id: "rss.queue.change_named", message: `Settings for ${name}` })}
          onPress={onQueue}
          {...locked}
        >
          <Trans id="rss.queue.change">Settings</Trans>
        </Button>
      </td>
      <td className="align-top py-3 pe-4" data-testid="rss-status">
        <Status feed={feed} />
        <Counts feed={feed} />
      </td>
      <td className={`align-top py-3 pe-4 ${DATE_CELL}`}>
        <When at={feed.last_fetched_at} />
      </td>
      <td className="align-top py-3">
        <div className="flex flex-wrap gap-3">
          {feed.active ? (
            <Button data-testid="rss-pause" onPress={() => onAsk("pause")} {...locked}>
              <Trans id="rss.pause">Pause</Trans>
            </Button>
          ) : (
            <Button
              data-testid="rss-resume"
              busy={resuming}
              onPress={onResume}
              {...(canEdit ? offline : locked)}
            >
              <Trans id="rss.resume">Resume</Trans>
            </Button>
          )}
          <Button rank="danger" data-testid="rss-delete" onPress={() => onAsk("delete")} {...locked}>
            <Trans id="rss.delete">Delete</Trans>
          </Button>
        </div>
      </td>
    </tr>
  );
}

// Each says first what it will do and what stays: the drafts a feed already made are never touched.
function AskDialog({
  kind,
  queued,
  busy,
  refused,
  onClose,
  onConfirm,
}: {
  kind: "pause" | "delete";
  queued: boolean;
  busy: boolean;
  refused: ApiError | null;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const pause = kind === "pause";
  return (
    <Confirm
      danger={!pause}
      testId={pause ? "rss-pause" : "rss-delete"}
      title={
        pause ? (
          <Trans id="rss.pause.title">Pause this feed?</Trans>
        ) : (
          <Trans id="rss.delete.title">Delete this feed?</Trans>
        )
      }
      body={
        <>
          {pause ? (
            <Trans id="rss.pause.impact">
              Nothing new is read while it is paused. Drafts already made stay in your posts.
            </Trans>
          ) : (
            <Trans id="rss.delete.impact">
              The feed stops and its list of items seen is forgotten. Drafts already made stay in your posts.
              This cannot be undone.
            </Trans>
          )}
          {queued ? (
            <>
              {" "}
              <Trans id="rss.queued.stay">Posts already in the queue stay scheduled and still go out.</Trans>
            </>
          ) : null}
        </>
      }
      confirm={
        pause ? (
          <Trans id="rss.pause.confirm">Pause feed</Trans>
        ) : (
          <Trans id="rss.delete.confirm">Delete feed</Trans>
        )
      }
      busy={busy}
      refused={refused}
      onClose={onClose}
      onConfirm={onConfirm}
    />
  );
}

function FeedHead() {
  return (
    <thead>
      <tr className="text-start text-sm text-text-muted">
        <th scope="col" className="pb-2 pe-4 text-start font-medium">
          <Trans id="rss.col.feed">Feed</Trans>
        </th>
        <th scope="col" className="pb-2 pe-4 text-start font-medium">
          <Trans id="rss.col.channels">Channels</Trans>
        </th>
        <th scope="col" className="pb-2 pe-4 text-start font-medium">
          <Trans id="rss.col.status">Last read</Trans>
        </th>
        <th scope="col" className="pb-2 pe-4 text-start font-medium">
          <Trans id="rss.col.when">When</Trans>
        </th>
        <th scope="col" className="pb-2 text-start font-medium">
          <Trans id="rss.col.actions">Actions</Trans>
        </th>
      </tr>
    </thead>
  );
}

function FeedGrid({
  feeds,
  canEdit,
  queues,
  onQueue,
  onAsk,
  onResume,
  resuming,
}: {
  feeds: Feed[];
  canEdit: boolean;
  queues: Queues;
  onQueue: (feed: Feed) => void;
  onAsk: (kind: "pause" | "delete", feed: Feed) => void;
  onResume: (feed: Feed) => void;
  resuming: boolean;
}) {
  const { t } = useLingui();
  // A scroll box is a tab stop, so a keyboard user can scroll a wide table.
  return (
    <section
      className="relative overflow-x-auto"
      aria-label={t({ id: "rss.table.caption", message: "Feeds of this workspace" })}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: the labelled region must be reachable to scroll it
      tabIndex={0}
      data-testid="rss-feeds-scroll"
    >
      <table className="w-full text-start" data-testid="rss-table">
        <caption className="sr-only">
          <Trans id="rss.table.caption">Feeds of this workspace</Trans>
        </caption>
        <FeedHead />
        <tbody>
          {feeds.map((feed) => (
            <FeedRow
              key={feed.id}
              feed={feed}
              canEdit={canEdit}
              queues={queues}
              onQueue={() => onQueue(feed)}
              onAsk={(kind) => onAsk(kind, feed)}
              onResume={() => onResume(feed)}
              resuming={resuming}
            />
          ))}
        </tbody>
      </table>
    </section>
  );
}

function FeedTable({
  workspace,
  feeds,
  queues,
  policy,
  canEdit,
  onChanged,
}: {
  workspace: string;
  feeds: Feed[];
  queues: Queues;
  policy: boolean;
  canEdit: boolean;
  onChanged: (feed: Feed | null, id: string) => void;
}) {
  const [asking, setAsking] = useState<Asking>(null);
  const [choosing, setChoosing] = useState<Feed | null>(null);
  const change = useChange(workspace, (feed, id) => {
    onChanged(feed, id);
    setAsking(null);
  });
  const done = async (kind: "pause" | "resume" | "delete", feed: Feed) => void (await change.run(feed, kind));
  return (
    <>
      <FeedGrid
        feeds={feeds}
        canEdit={canEdit}
        queues={queues}
        onQueue={setChoosing}
        onAsk={(kind, feed) => {
          change.clear();
          setAsking({ feed, kind });
        }}
        onResume={(feed) => void done("resume", feed)}
        resuming={change.busy && asking === null}
      />
      {change.refused !== null && asking === null ? (
        <ErrorPanel
          focusOnMount
          error={change.refused}
          what={<Trans id="rss.change.failed">We could not change this feed</Trans>}
        />
      ) : null}
      {choosing === null ? null : (
        <QueueDialog
          workspace={workspace}
          feed={choosing}
          queues={queues}
          policy={policy}
          onClose={() => setChoosing(null)}
          onSaved={(feed) => {
            onChanged(feed, feed.id);
            setChoosing(null);
          }}
        />
      )}
      {asking === null ? null : (
        <AskDialog
          queued={asking.feed.queue_id !== null}
          kind={asking.kind}
          busy={change.busy}
          refused={change.refused}
          onClose={() => setAsking(null)}
          onConfirm={() => void done(asking.kind, asking.feed)}
        />
      )}
    </>
  );
}

function Loaded({
  workspace,
  feeds,
  policy,
  canEdit,
  onReplace,
}: {
  workspace: string;
  feeds: Feed[];
  policy: boolean;
  canEdit: boolean;
  onReplace: (feeds: Feed[]) => void;
}) {
  const { t } = useLingui();
  const queues = useLoad(queueList, `/api/v1/workspaces/${workspace}/queues`);
  const [adding, setAdding] = useState(false);
  const readOnly = {
    "aria-disabled": true as const,
    reason: t({ id: "rss.read_only", message: "You can read feeds but cannot change them." }),
  };
  return (
    <section className="flex flex-col gap-6" data-testid="rss-page">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="font-heading text-2xl">
          <Trans id="rss.title">Feeds</Trans>
        </h1>
        {feeds.length > 0 ? (
          <Button
            rank="primary"
            data-testid="rss-add"
            onPress={() => setAdding(true)}
            {...(canEdit ? {} : readOnly)}
          >
            <Trans id="rss.add">Add a feed</Trans>
          </Button>
        ) : null}
      </div>
      {feeds.length === 0 ? (
        <EmptyState
          kind="first-use"
          title={<Trans id="rss.empty.title">No feeds yet</Trans>}
          {...(canEdit
            ? {
                action: {
                  label: t({ id: "rss.add", message: "Add a feed" }),
                  onPress: () => setAdding(true),
                  testId: "rss-add",
                },
              }
            : {})}
        >
          <Trans id="rss.empty.body">
            Add the address of an RSS or Atom feed. Each new item becomes a draft on the channels you choose,
            or goes into a queue if you choose one.
          </Trans>
        </EmptyState>
      ) : (
        <FeedTable
          workspace={workspace}
          feeds={feeds}
          queues={queues}
          policy={policy}
          canEdit={canEdit}
          onChanged={(feed, id) =>
            onReplace(
              feed === null
                ? feeds.filter((one) => one.id !== id)
                : feeds.map((one) => (one.id === id ? feed : one)),
            )
          }
        />
      )}
      {adding ? (
        <AddFeed
          workspace={workspace}
          queues={queues}
          policy={policy}
          onClose={() => setAdding(false)}
          onSaved={(feed) => {
            onReplace([...feeds.filter((one) => one.id !== feed.id), feed]);
            setAdding(false);
          }}
        />
      ) : null}
    </section>
  );
}

export function RssPage() {
  const { ws = "" } = useParams();
  const shell = useShellData();
  const canEdit = useCanEditPosts(ws);
  // A workspace holds at most 20 feeds, so one read holds all of them.
  const feeds = useLoad(feedList, `/api/v1/workspaces/${ws}/rss-feeds`);
  if (isUnknownWorkspace(shell, ws)) return <NotFoundPage />;
  if (feeds.state.status === "failed") {
    return (
      <ErrorPanel
        focusOnMount
        error={feeds.state.error}
        what={<Trans id="rss.load.what">We could not load the feeds</Trans>}
        onRetry={feeds.reload}
      />
    );
  }
  if (feeds.state.status === "loading") {
    return (
      <LoadingStatus
        shape="rows"
        label={<Trans id="rss.loading">Loading feeds</Trans>}
        retry={feeds.reload}
        reserve="min-h-24"
      />
    );
  }
  const { items, approval_policy: policy } = feeds.state.data;
  return (
    <Loaded
      workspace={ws}
      feeds={items}
      policy={policy}
      canEdit={canEdit}
      onReplace={(items) => feeds.replace({ items, approval_policy: policy })}
    />
  );
}
