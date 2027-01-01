import { Trans, useLingui } from "@lingui/react/macro";
import { type ReactNode, useState } from "react";
import { useParams } from "react-router";
import { z } from "zod";
import { readZone } from "../../account/prefs";
import { useLoad } from "../../account/use-load";
import { requestPages } from "../../http/client";
import { ForbiddenPage, NotFoundPage } from "../../pages/system-pages";
import { isUnknownWorkspace, useCanEditPosts, useShellData } from "../../shell/shell-data";
import { Button } from "../../ui/button";
import { EmptyState } from "../../ui/empty-state";
import { ErrorPanel } from "../../ui/error-panel";
import { LoadingStatus, useFirstSettled } from "../../ui/loading-status";
import { useTemporal } from "../../zones/zone-pair";
import { type Channel, channelSchema } from "../channels/channel-facts";
import { QueueCard } from "./queue-card";
import { type Queue, queueSchema } from "./queue-data";
import { QueueEditor } from "./queue-editor";

// The workspace's queues, their weekly slots and the next ten times each posts. A viewer reads; a member with
// posts.edit also changes, pauses and resumes them.
export const queueList = z.array(queueSchema);
const channelList = z.array(channelSchema);

type Editing = { queue: Queue | null } | null;

// As tall as the New queue button, so the row does not grow when the button joins it.
function Header({ children }: { children?: ReactNode }) {
  return (
    <div className="flex min-h-10 flex-wrap items-center justify-between gap-3">
      <h1 className="font-heading text-2xl">
        <Trans id="queues.title">Queues</Trans>
      </h1>
      {children}
    </div>
  );
}

function QueueList({
  workspace,
  queues,
  channels,
  channelsFailed,
  canEdit,
  onReplace,
  onRemove,
  onReload,
}: {
  workspace: string;
  queues: Queue[];
  channels: readonly Channel[];
  channelsFailed: boolean;
  canEdit: boolean;
  onReplace: (saved: Queue) => void;
  onRemove: (id: string) => void;
  onReload: () => void;
}) {
  const { t } = useLingui();
  const [editing, setEditing] = useState<Editing>(null);
  return (
    <section className="flex flex-col gap-6" data-testid="queues-page">
      <Header>
        {canEdit && queues.length > 0 ? (
          <Button rank="primary" data-testid="queue-new" onPress={() => setEditing({ queue: null })}>
            <Trans id="queues.new">New queue</Trans>
          </Button>
        ) : null}
      </Header>
      {channelsFailed ? (
        <p data-testid="queues-channels-failed" role="status" className="text-text-muted">
          <Trans id="queues.channels_failed">
            We could not load your channels, so the channels of a queue cannot be changed now. Reload the page
            to try again.
          </Trans>
        </p>
      ) : null}
      {queues.length === 0 ? (
        <EmptyState
          kind="first-use"
          title={<Trans id="queues.empty.title">No queues yet</Trans>}
          {...(canEdit
            ? {
                action: {
                  label: t({ id: "queues.empty.action", message: "Create a queue" }),
                  onPress: () => setEditing({ queue: null }),
                  testId: "queue-new",
                },
              }
            : {})}
        >
          <Trans id="queues.empty.body">
            A queue posts at the same times every week. Make one and add posts to it.
          </Trans>
        </EmptyState>
      ) : (
        <ul className="flex flex-col gap-4">
          {queues.map((queue) => (
            <QueueCard
              key={queue.id}
              workspace={workspace}
              queue={queue}
              canEdit={canEdit}
              onEdit={() => setEditing({ queue })}
              onChanged={onReplace}
              onRemoved={onRemove}
              onReload={onReload}
            />
          ))}
        </ul>
      )}
      {editing === null ? null : (
        <QueueEditor
          workspace={workspace}
          queue={editing.queue}
          channels={channels}
          zone={readZone()}
          onClose={() => setEditing(null)}
          onSaved={(saved) => {
            onReplace(saved);
            setEditing(null);
          }}
        />
      )}
    </section>
  );
}

function Loading({ retry }: { retry: () => void }) {
  return (
    <section className="flex flex-col gap-6">
      <Header />
      <LoadingStatus
        shape="rows"
        label={<Trans id="queues.loading">Loading queues</Trans>}
        retry={retry}
        reserve="min-h-[40rem]"
      />
    </section>
  );
}

export function QueuesPage() {
  const { ws = "" } = useParams();
  const shell = useShellData();
  const canEdit = useCanEditPosts(ws);
  const base = `/api/v1/workspaces/${ws}`;
  // The queue list is bounded by its cap, so one read holds all of it.
  const queues = useLoad(queueList, `${base}/queues`);
  const channels = useLoad(channelList, `${base}/channels?limit=100`, 0, requestPages);
  // The time library the next-times list needs arrives on its own, and the list pushes the buttons below it out of view
  // when it does, so the page waits for it with the two reads.
  const temporal = useTemporal();
  const settled = useFirstSettled([
    queues.state.status,
    channels.state.status,
    temporal ? "ready" : "loading",
  ]);
  if (isUnknownWorkspace(shell, ws)) return <NotFoundPage />;
  if (queues.state.status === "failed") {
    if (queues.state.error.state === "forbidden") return <ForbiddenPage />;
    return (
      <ErrorPanel
        focusOnMount
        error={queues.state.error}
        what={<Trans id="queues.load.what">We could not load the queues</Trans>}
        onRetry={queues.reload}
      />
    );
  }
  if (queues.state.status === "loading" || !settled) {
    return <Loading retry={queues.reload} />;
  }
  const list = queues.state.data;
  return (
    <QueueList
      workspace={ws}
      queues={list}
      channels={channels.state.status === "done" ? channels.state.data : []}
      channelsFailed={channels.state.status === "failed"}
      canEdit={canEdit}
      onReplace={(saved) =>
        queues.replace(
          list.some((one) => one.id === saved.id)
            ? list.map((one) => (one.id === saved.id ? saved : one))
            : [...list, saved],
        )
      }
      onReload={queues.refresh}
      onRemove={(id) => queues.replace(list.filter((one) => one.id !== id))}
    />
  );
}
