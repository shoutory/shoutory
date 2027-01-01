import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { useParams } from "react-router";
import { readZone } from "../../account/prefs";
import { useLoad } from "../../account/use-load";
import { formatDate, formatNumber } from "../../i18n/i18n";
import { NotFoundPage } from "../../pages/system-pages";
import { useOnline } from "../../shell/offline-banner";
import { isUnknownWorkspace, useCanEditPosts, useShellData } from "../../shell/shell-data";
import { Button } from "../../ui/button";
import { DirText } from "../../ui/dir-text";
import { EmptyState } from "../../ui/empty-state";
import { ErrorPanel } from "../../ui/error-panel";
import { keepPlace } from "../../ui/keep-place";
import { LoadingStatus } from "../../ui/loading-status";
import { DATE_CELL, useFormatPrefs } from "../../ui/localized";
import { type Pool, type PoolItem, poolList } from "./evergreen-data";
import { AddPostDialog, Confirm, PoolDialog, remove } from "./evergreen-dialogs";

// The workspace's evergreen pools: the published posts each one recycles, the gap it keeps, what its last fill said and
// a preview of the posts it would make next. A viewer reads; a member with posts.edit also adds, changes and removes.
function useWords(): Record<string, string> {
  const { t } = useLingui();
  return {
    ok: t({ id: "evergreen.status.ok", message: "Every free slot of the week has a post." }),
    pool_empty: t({ id: "evergreen.status.pool_empty", message: "The pool has no post yet." }),
    too_soon: t({ id: "evergreen.status.too_soon", message: "The next slot is too close to now." }),
    within_gap: t({
      id: "evergreen.status.within_gap",
      message: "The other free slots wait until a post is outside its gap.",
    }),
    channel_not_in_queue: t({
      id: "evergreen.status.channel_not_in_queue",
      message: "A channel of a post is no longer in the queue.",
    }),
    channel_not_connected: t({
      id: "evergreen.status.channel_not_connected",
      message: "A channel of a post is not connected. Reconnect it.",
    }),
    source_deleted: t({ id: "evergreen.status.source_deleted", message: "A post in the pool was deleted." }),
    media_unavailable: t({
      id: "evergreen.status.media_unavailable",
      message: "A picture or video of a post is no longer available.",
    }),
    author_unavailable: t({
      id: "evergreen.status.author_unavailable",
      message: "The member who made this pool can no longer edit posts. Save the pool as a member who can.",
    }),
    no_eligible_approver: t({
      id: "evergreen.status.no_eligible_approver",
      message: "No one but the person who made this pool can approve its posts. Change the approval steps.",
    }),
    item_unusable: t({
      id: "evergreen.status.item_unusable",
      message: "A post in the pool could not be copied. Remove it or add it again.",
    }),
    queue_paused: t({
      id: "evergreen.status.queue_paused",
      message: "The queue is paused. Resume it to fill slots.",
    }),
    no_free_slot: t({
      id: "evergreen.status.no_free_slot",
      message: "The queue has no free slot in the next 7 days.",
    }),
  };
}

function When({ at }: { at: string }) {
  const prefs = useFormatPrefs();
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

function Status({ pool }: { pool: Pool }) {
  const words = useWords();
  // The last fill's "empty" is old news once a post is in the pool again.
  if (pool.last_fill_status === null || (pool.last_fill_status === "pool_empty" && pool.items.length > 0)) {
    return <Trans id="evergreen.status.waiting">Not filled yet</Trans>;
  }
  return (
    <>
      {words[pool.last_fill_status] ?? (
        <Trans id="evergreen.status.unknown">The last fill did not finish</Trans>
      )}
    </>
  );
}

// What the pool would make in the coming week, called a preview and never scheduled: nothing is made until the worker runs.
function Preview({ pool }: { pool: Pool }) {
  const words = useWords();
  const text = (id: string) => pool.items.find((item) => item.id === id)?.text ?? "";
  if (pool.next_picks.length === 0 && pool.held_back.length === 0) return null;
  return (
    <div data-testid="evergreen-preview">
      <h3 className="text-sm font-medium">
        <Trans id="evergreen.preview.title">Preview of the next uses</Trans>
      </h3>
      <ul className="flex flex-col gap-1 text-sm">
        {pool.next_picks.map((pick) => (
          <li key={pick.slot} data-testid="evergreen-pick">
            <When at={pick.slot} /> <DirText>{text(pick.item_id)}</DirText>
          </li>
        ))}
        {pool.held_back.map((miss) => (
          <li key={miss.slot} className="text-text-muted" data-testid="evergreen-held-back">
            <When at={miss.slot} /> {words[miss.reason] ?? miss.reason}
          </li>
        ))}
      </ul>
    </div>
  );
}

type Asking =
  | { kind: "delete-pool"; pool: Pool }
  | { kind: "remove-item"; pool: Pool; item: PoolItem }
  | { kind: "edit"; pool: Pool }
  | { kind: "add-post"; pool: Pool }
  | { kind: "add-pool" }
  | null;

function useGate(canEdit: boolean) {
  const { t } = useLingui();
  const online = useOnline();
  if (!canEdit) {
    return {
      "aria-disabled": true as const,
      reason: t({ id: "evergreen.read_only", message: "You can read pools but cannot change them." }),
    };
  }
  return online
    ? {}
    : {
        "aria-disabled": true as const,
        reason: t({ id: "auth.offline", message: "You are offline. This needs the server." }),
      };
}

function PoolCard({
  pool,
  canEdit,
  onAsk,
}: {
  pool: Pool;
  canEdit: boolean;
  onAsk: (asking: Asking) => void;
}) {
  const gate = useGate(canEdit);
  const days = formatNumber(pool.min_gap_days, useFormatPrefs());
  return (
    <section
      className="flex flex-col gap-3 rounded-md border border-border p-4"
      data-testid="evergreen-pool"
      data-pool={pool.id}
      ref={keepPlace}
    >
      <h2 className="font-heading text-xl">
        <DirText>{pool.queue_name}</DirText>
      </h2>
      <p className="text-sm text-text-muted">
        <Trans id="evergreen.gap_line">At least {days} days between two uses of a post</Trans>
      </p>
      <p data-testid="evergreen-status">
        <Status pool={pool} />
        {pool.last_fill_at === null ? null : (
          <>
            {" "}
            <When at={pool.last_fill_at} />
          </>
        )}
      </p>
      <Preview pool={pool} />
      <div className="flex flex-wrap gap-3">
        <Button data-testid="evergreen-add-post" onPress={() => onAsk({ kind: "add-post", pool })} {...gate}>
          <Trans id="evergreen.add_post">Add a post</Trans>
        </Button>
        <Button data-testid="evergreen-edit" onPress={() => onAsk({ kind: "edit", pool })} {...gate}>
          <Trans id="evergreen.edit">Change the gap</Trans>
        </Button>
        <Button
          rank="danger"
          data-testid="evergreen-delete"
          onPress={() => onAsk({ kind: "delete-pool", pool })}
          {...gate}
        >
          <Trans id="evergreen.delete">Delete pool</Trans>
        </Button>
      </div>
    </section>
  );
}

function ItemRow({
  pool,
  item,
  canEdit,
  onAsk,
}: {
  pool: Pool;
  item: PoolItem;
  canEdit: boolean;
  onAsk: (asking: Asking) => void;
}) {
  const gate = useGate(canEdit);
  const uses = formatNumber(item.uses, useFormatPrefs());
  return (
    <tr ref={keepPlace} data-testid="evergreen-item" className="border-t border-border">
      <td className="align-top py-3 pe-4">
        <DirText>{item.text === "" ? item.post_id : item.text}</DirText>
        {item.blocked === "source_deleted" ? (
          <p className="text-sm text-text-muted">
            <Trans id="evergreen.item.source_deleted">
              Passed over: the post was removed from a channel.
            </Trans>
          </p>
        ) : null}
      </td>
      <td className="align-top py-3 pe-4">
        <DirText>{pool.queue_name}</DirText>
      </td>
      <td className={`align-top py-3 pe-4 ${DATE_CELL}`}>
        {item.uses === 0 ? (
          <Trans id="evergreen.never_used">Not used yet</Trans>
        ) : (
          <When at={item.last_used_at} />
        )}
      </td>
      <td className="align-top py-3 pe-4">{uses}</td>
      <td className="align-top py-3">
        <Button
          data-testid="evergreen-remove"
          onPress={() => onAsk({ kind: "remove-item", pool, item })}
          {...gate}
        >
          <Trans id="evergreen.remove">Remove</Trans>
        </Button>
      </td>
    </tr>
  );
}

function ItemTable({
  pools,
  canEdit,
  onAsk,
}: {
  pools: Pool[];
  canEdit: boolean;
  onAsk: (asking: Asking) => void;
}) {
  const { t } = useLingui();
  const rows = pools.flatMap((pool) => pool.items.map((item) => ({ pool, item })));
  if (rows.length === 0) return null;
  return (
    <section
      className="relative overflow-x-auto"
      aria-label={t({ id: "evergreen.table.caption", message: "Posts in the pools of this workspace" })}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: the labelled region must be reachable to scroll it
      tabIndex={0}
      data-testid="evergreen-items-scroll"
    >
      <table className="w-full text-start" data-testid="evergreen-table">
        <thead>
          <tr className="text-start text-sm text-text-muted">
            {[
              <Trans key="p" id="evergreen.col.post">
                Post
              </Trans>,
              <Trans key="q" id="evergreen.col.pool">
                Pool
              </Trans>,
              <Trans key="l" id="evergreen.col.last">
                Last used
              </Trans>,
              <Trans key="u" id="evergreen.col.uses">
                Uses
              </Trans>,
              <Trans key="a" id="evergreen.col.actions">
                Actions
              </Trans>,
            ].map((label) => (
              <th key={label.key} scope="col" className="pb-2 pe-4 text-start font-medium">
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(({ pool, item }) => (
            <ItemRow key={item.id} pool={pool} item={item} canEdit={canEdit} onAsk={onAsk} />
          ))}
        </tbody>
      </table>
    </section>
  );
}

// Each says first what it will do and what stays: the posts a pool already made are never touched.
function Questions({
  workspace,
  asking,
  pools,
  onClose,
  onDone,
}: {
  workspace: string;
  asking: NonNullable<Asking>;
  pools: Pool[];
  onClose: () => void;
  onDone: () => void;
}) {
  const taken = new Set(pools.flatMap((pool) => pool.items.map((item) => item.post_id)));
  if (asking.kind === "add-pool" || asking.kind === "edit") {
    const pool = asking.kind === "edit" ? asking.pool : null;
    return (
      <PoolDialog
        workspace={workspace}
        pool={pool}
        taken={new Set(pools.map((one) => one.queue_id))}
        onClose={onClose}
        onSaved={onDone}
      />
    );
  }
  if (asking.kind === "add-post") {
    return (
      <AddPostDialog
        workspace={workspace}
        pool={asking.pool}
        taken={taken}
        onClose={onClose}
        onSaved={onDone}
      />
    );
  }
  return <Removal workspace={workspace} asking={asking} onClose={onClose} onDone={onDone} />;
}

function Removal({
  workspace,
  asking,
  onClose,
  onDone,
}: {
  workspace: string;
  asking: Extract<NonNullable<Asking>, { kind: "delete-pool" | "remove-item" }>;
  onClose: () => void;
  onDone: () => void;
}) {
  const base = `/api/v1/workspaces/${workspace}/evergreen-pools`;
  const deletePool = asking.kind === "delete-pool";
  return (
    <Confirm
      danger={deletePool}
      testId={deletePool ? "evergreen-delete" : "evergreen-remove"}
      title={
        deletePool ? (
          <Trans id="evergreen.delete.title">Delete this pool?</Trans>
        ) : (
          <Trans id="evergreen.remove.title">Remove this post from the pool?</Trans>
        )
      }
      body={
        deletePool ? (
          <Trans id="evergreen.delete.impact">
            The pool and its list of posts are forgotten and nothing new is made from it. Posts it already
            made stay scheduled. This cannot be undone.
          </Trans>
        ) : (
          <Trans id="evergreen.remove.impact">
            The post is not used again by this pool. Posts it already made stay scheduled, and the original is
            not touched.
          </Trans>
        )
      }
      confirm={
        deletePool ? (
          <Trans id="evergreen.delete.confirm">Delete pool</Trans>
        ) : (
          <Trans id="evergreen.remove.confirm">Remove post</Trans>
        )
      }
      run={() =>
        remove(deletePool ? `${base}/${asking.pool.id}` : `${base}/${asking.pool.id}/items/${asking.item.id}`)
      }
      onDone={onDone}
      onClose={onClose}
    />
  );
}

function Loaded({
  workspace,
  pools,
  canEdit,
  onChanged,
}: {
  workspace: string;
  pools: Pool[];
  canEdit: boolean;
  onChanged: () => void;
}) {
  const { t } = useLingui();
  const gate = useGate(canEdit);
  const [asking, setAsking] = useState<Asking>(null);
  return (
    <section className="flex flex-col gap-6" data-testid="evergreen-page">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 tabIndex={-1} data-testid="evergreen-heading" className="font-heading text-2xl outline-none">
          <Trans id="evergreen.title">Evergreen pools</Trans>
        </h1>
        {pools.length > 0 ? (
          <Button
            rank="primary"
            data-testid="evergreen-add"
            onPress={() => setAsking({ kind: "add-pool" })}
            {...gate}
          >
            <Trans id="evergreen.add">Add a pool</Trans>
          </Button>
        ) : null}
      </div>
      {pools.length === 0 ? (
        <EmptyState
          kind="first-use"
          title={<Trans id="evergreen.empty.title">No evergreen pools yet</Trans>}
          {...(canEdit
            ? {
                action: {
                  label: t({ id: "evergreen.add", message: "Add a pool" }),
                  onPress: () => setAsking({ kind: "add-pool" }),
                  testId: "evergreen-add",
                },
              }
            : {})}
        >
          <Trans id="evergreen.empty.body">
            A pool keeps posts that already went out and puts them back into the free slots of a queue, never
            twice inside the gap you choose.
          </Trans>
        </EmptyState>
      ) : (
        <>
          {pools.map((pool) => (
            <PoolCard key={pool.id} pool={pool} canEdit={canEdit} onAsk={setAsking} />
          ))}
          <ItemTable pools={pools} canEdit={canEdit} onAsk={setAsking} />
        </>
      )}
      {asking === null ? null : (
        <Questions
          workspace={workspace}
          asking={asking}
          pools={pools}
          onClose={() => setAsking(null)}
          onDone={() => {
            setAsking(null);
            onChanged();
          }}
        />
      )}
    </section>
  );
}

export function EvergreenPage() {
  const { ws = "" } = useParams();
  const shell = useShellData();
  const canEdit = useCanEditPosts(ws);
  // A workspace holds at most 20 pools, so one read holds all of them.
  const pools = useLoad(poolList, `/api/v1/workspaces/${ws}/evergreen-pools`);
  if (isUnknownWorkspace(shell, ws)) return <NotFoundPage />;
  if (pools.state.status === "failed") {
    return (
      <ErrorPanel
        focusOnMount
        error={pools.state.error}
        what={<Trans id="evergreen.load.what">We could not load the pools</Trans>}
        onRetry={pools.reload}
      />
    );
  }
  if (pools.state.status === "loading") {
    return (
      <LoadingStatus
        shape="rows"
        label={<Trans id="evergreen.loading">Loading pools</Trans>}
        retry={pools.reload}
        reserve="min-h-24"
      />
    );
  }
  return <Loaded workspace={ws} pools={pools.state.data} canEdit={canEdit} onChanged={pools.refresh} />;
}
