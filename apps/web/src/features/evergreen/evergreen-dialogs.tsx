import { Trans, useLingui } from "@lingui/react/macro";
import { type FormEvent, type ReactNode, useState } from "react";
import { type ZodType, z } from "zod";
import { useLoad } from "../../account/use-load";
import { ApiError, keyedPost, request } from "../../http/client";
import { useOnline } from "../../shell/offline-banner";
import { Button } from "../../ui/button";
import { Choice, Choices } from "../../ui/choices";
import { Dialog } from "../../ui/dialog";
import { DirText } from "../../ui/dir-text";
import { ErrorPanel } from "../../ui/error-panel";
import { keepPlace } from "../../ui/keep-place";
import { LoadingStatus } from "../../ui/loading-status";
import { Select } from "../../ui/select";
import { TextField } from "../../ui/text-field";
import {
  gapOf,
  itemSchema,
  MAX_GAP,
  MIN_GAP,
  type Pool,
  poolSchema,
  publishedPosts,
  queueNames,
} from "./evergreen-data";

type Titles = Record<string, string>;

// The posts list answers its own envelope with a cursor, so it is read as it comes; the newest hundred are offered.
const readBare = <T,>(schema: ZodType<T>, path: string) => request(schema, path, { envelope: false });

function useItemTitles(): Titles {
  const { t } = useLingui();
  return {
    not_published: t({ id: "evergreen.refused.not_published", message: "This post has not gone out yet" }),
    already_in_pool: t({ id: "evergreen.refused.in_pool", message: "This post is already in a pool" }),
    channel_not_in_queue: t({
      id: "evergreen.refused.channel",
      message: "A channel of this post is not in the queue",
    }),
    is_copy: t({ id: "evergreen.refused.copy", message: "A pool made this post" }),
  };
}

function usePoolTitles(): Titles {
  const { t } = useLingui();
  return {
    pool_exists: t({ id: "evergreen.refused.exists", message: "This queue already has a pool" }),
    pool_cap: t({ id: "evergreen.refused.pool_cap", message: "This workspace has 20 pools" }),
    item_cap: t({ id: "evergreen.refused.item_cap", message: "This pool has 500 posts" }),
    version_changed: t({ id: "evergreen.refused.changed", message: "Someone changed this pool first" }),
  };
}

// The title names what stopped the write; the reason catalogue says what to do.
function Refusal({ error }: { error: ApiError }) {
  const { t } = useLingui();
  const titles = { ...useItemTitles(), ...usePoolTitles() };
  const what =
    titles[String(error.details?.reason ?? "")] ??
    t({ id: "evergreen.refused.failed", message: "We could not make this change" });
  return <ErrorPanel focusOnMount error={error} what={what} />;
}

// One write at a time: busy while it runs, and its refusal kept for the dialog to show.
function useWrite<T>(run: () => Promise<T>, done: (saved: T) => void) {
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<ApiError | null>(null);
  const go = async () => {
    if (busy) return;
    setBusy(true);
    setRefused(null);
    try {
      done(await run());
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setRefused(error);
    } finally {
      setBusy(false);
    }
  };
  return { busy, refused, go };
}

function Footer({
  busy,
  blocked,
  label,
  testId,
  onClose,
  submit,
  onPress,
  danger = false,
}: {
  danger?: boolean;
  busy: boolean;
  blocked: boolean;
  label: ReactNode;
  testId: string;
  onClose: () => void;
  submit?: boolean;
  onPress?: () => void;
}) {
  const { t } = useLingui();
  const online = useOnline();
  return (
    <div className="flex flex-wrap justify-end gap-3">
      <Button onPress={onClose} aria-disabled={busy}>
        <Trans id="evergreen.cancel">Cancel</Trans>
      </Button>
      <Button
        rank={danger ? "danger" : "primary"}
        {...(submit ? { type: "submit" as const } : {})}
        {...(onPress ? { onPress } : {})}
        data-testid={testId}
        busy={busy}
        aria-disabled={!online || busy || blocked}
        {...(online
          ? {}
          : { reason: t({ id: "auth.offline", message: "You are offline. This needs the server." }) })}
      >
        {label}
      </Button>
    </div>
  );
}

export function Confirm({
  title,
  body,
  confirm,
  testId,
  run,
  onDone,
  onClose,
  danger = false,
}: {
  danger?: boolean;
  title: ReactNode;
  body: ReactNode;
  confirm: ReactNode;
  testId: string;
  run: () => Promise<unknown>;
  onDone: () => void;
  onClose: () => void;
}) {
  const write = useWrite(run, onDone);
  return (
    <Dialog
      isOpen
      role="alertdialog"
      locked={write.busy}
      onOpenChange={(open) => !open && onClose()}
      title={title}
    >
      <div className="flex flex-col gap-3" data-testid={`${testId}-dialog`}>
        <p data-testid={`${testId}-impact`}>{body}</p>
        {write.refused === null ? null : <Refusal error={write.refused} />}
        <Footer
          danger={danger}
          busy={write.busy}
          blocked={false}
          label={confirm}
          testId={`${testId}-confirm`}
          onClose={onClose}
          onPress={() => void write.go()}
        />
      </div>
    </Dialog>
  );
}

function QueueChoice({
  workspace,
  taken,
  value,
  onChange,
}: {
  workspace: string;
  taken: ReadonlySet<string>;
  value: string;
  onChange: (id: string) => void;
}) {
  const { t } = useLingui();
  const queues = useLoad(queueNames, `/api/v1/workspaces/${workspace}/queues`);
  if (queues.state.status === "loading") {
    return (
      <LoadingStatus
        shape="rows"
        label={<Trans id="evergreen.queues_loading">Loading queues</Trans>}
        retry={queues.reload}
      />
    );
  }
  if (queues.state.status === "failed") {
    return (
      <ErrorPanel
        error={queues.state.error}
        what={<Trans id="evergreen.queues_failed">We could not load your queues</Trans>}
        onRetry={queues.reload}
      />
    );
  }
  const free = queues.state.data.filter((queue) => !taken.has(queue.id));
  if (free.length === 0) {
    return (
      <p data-testid="evergreen-no-queue">
        <Trans id="evergreen.no_queue">Every queue has a pool already, or this workspace has no queue.</Trans>
      </p>
    );
  }
  return (
    <Select
      label={t({ id: "evergreen.add.queue", message: "Queue to refill" })}
      testId="evergreen-queue"
      value={value}
      onChange={onChange}
      options={free.map((queue) => ({ value: queue.id, label: queue.name }))}
    />
  );
}

function GapField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const { t } = useLingui();
  return (
    <TextField
      label={t({ id: "evergreen.gap", message: "Days between two uses of a post (1 to 365)" })}
      testId="evergreen-gap"
      placeholder={t({ id: "evergreen.ph.gap", message: "30" })}
      ltr
      inputMode="numeric"
      value={value}
      onChange={onChange}
      {...(gapOf(value) === null
        ? {
            errorMessage: t({
              id: "evergreen.gap.invalid",
              message: `Use a whole number from ${MIN_GAP} to ${MAX_GAP}.`,
            }),
          }
        : {})}
    />
  );
}

export function PoolDialog({
  workspace,
  pool,
  taken,
  onClose,
  onSaved,
}: {
  workspace: string;
  pool: Pool | null;
  taken: ReadonlySet<string>;
  onClose: () => void;
  onSaved: (saved: Pool) => void;
}) {
  const [queue, setQueue] = useState("");
  const [gap, setGap] = useState(String(pool?.min_gap_days ?? 30));
  const [post] = useState(keyedPost);
  const days = gapOf(gap);
  const base = `/api/v1/workspaces/${workspace}/evergreen-pools`;
  const write = useWrite(
    () =>
      pool === null
        ? post(poolSchema, base, { queue_id: queue, min_gap_days: days })
        : post(
            poolSchema,
            `${base}/${pool.id}`,
            { min_gap_days: days, version: pool.version },
            { method: "PUT" },
          ),
    onSaved,
  );
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (days !== null && (pool !== null || queue !== "")) void write.go();
  };
  return (
    <Dialog
      isOpen
      locked={write.busy}
      onOpenChange={(open) => !open && onClose()}
      title={
        pool === null ? (
          <Trans id="evergreen.add.title">Add a pool</Trans>
        ) : (
          <Trans id="evergreen.edit.title">Change the gap</Trans>
        )
      }
    >
      <form onSubmit={submit} className="flex flex-col gap-4" data-testid="evergreen-pool-form">
        {pool === null ? (
          <QueueChoice workspace={workspace} taken={taken} value={queue} onChange={setQueue} />
        ) : null}
        <GapField value={gap} onChange={setGap} />
        {write.refused === null ? null : <Refusal error={write.refused} />}
        <Footer
          submit
          busy={write.busy}
          blocked={days === null || (pool === null && queue === "")}
          label={<Trans id="evergreen.save">Save pool</Trans>}
          testId="evergreen-pool-submit"
          onClose={onClose}
        />
      </form>
    </Dialog>
  );
}

function PostChoices({
  workspace,
  taken,
  value,
  onChange,
}: {
  workspace: string;
  taken: ReadonlySet<string>;
  value: string;
  onChange: (id: string) => void;
}) {
  const { t } = useLingui();
  const { posts, rows, next, busy, failure, more } = usePublished(workspace);
  if (posts.state.status === "loading") {
    return (
      <LoadingStatus
        shape="rows"
        label={<Trans id="evergreen.posts_loading">Loading published posts</Trans>}
        retry={posts.reload}
      />
    );
  }
  if (posts.state.status === "failed") {
    return (
      <ErrorPanel
        error={posts.state.error}
        what={<Trans id="evergreen.posts_failed">We could not load your published posts</Trans>}
        onRetry={posts.reload}
      />
    );
  }
  const free = rows.filter((one) => !taken.has(one.id));
  if (free.length === 0 && next === null) {
    return (
      <p data-testid="evergreen-no-posts">
        <Trans id="evergreen.no_posts">
          No published post is left to add. A post joins a pool only after it went out once.
        </Trans>
      </p>
    );
  }
  return (
    <>
      {free.length === 0 ? (
        <p data-testid="evergreen-none-here">
          <Trans id="evergreen.posts_none_here">
            None of these posts can be added. Show more to see others.
          </Trans>
        </p>
      ) : (
        <Choices
          label={t({ id: "evergreen.add_post.pick", message: "Published post" })}
          value={value}
          onChange={onChange}
        >
          {free.map((one) => (
            <Choice key={one.id} value={one.id} testId="evergreen-post-choice">
              <DirText>{one.excerpt ?? one.id}</DirText>
            </Choice>
          ))}
        </Choices>
      )}
      {failure ? (
        <ErrorPanel
          error={failure}
          what={<Trans id="evergreen.posts_failed">We could not load your published posts</Trans>}
        />
      ) : null}
      {next === null ? null : (
        <div ref={keepPlace}>
          <Button data-testid="evergreen-posts-more" busy={busy} onPress={() => void more()}>
            <Trans id="evergreen.posts_more">Show more</Trans>
          </Button>
        </div>
      )}
    </>
  );
}

// The first page is read as the dialog opens; each further one is added below it.
function usePublished(workspace: string) {
  const path = `/api/v1/workspaces/${workspace}/posts?status=published&limit=100`;
  const posts = useLoad(publishedPosts, path, 0, readBare);
  const [later, setLater] = useState<z.infer<typeof publishedPosts>[]>([]);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ApiError | null>(null);
  const pages = posts.state.status === "done" ? [posts.state.data, ...later] : [];
  const rows = pages.flatMap((page) => page.data);
  const next = pages.at(-1)?.meta.next_cursor ?? null;
  const more = async () => {
    if (busy || next === null) return;
    setBusy(true);
    setFailure(null);
    try {
      const page = await readBare(publishedPosts, `${path}&cursor=${encodeURIComponent(next)}`);
      setLater((now) => [...now, page]);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setFailure(error);
    } finally {
      setBusy(false);
    }
  };
  return { posts, rows, next, busy, failure, more };
}

export function AddPostDialog({
  workspace,
  pool,
  taken,
  onClose,
  onSaved,
}: {
  workspace: string;
  pool: Pool;
  taken: ReadonlySet<string>;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [chosen, setChosen] = useState("");
  const [post] = useState(keyedPost);
  const write = useWrite(
    () =>
      post(itemSchema, `/api/v1/workspaces/${workspace}/evergreen-pools/${pool.id}/items`, {
        post_id: chosen,
      }),
    onSaved,
  );
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (chosen !== "") void write.go();
  };
  return (
    <Dialog
      isOpen
      locked={write.busy}
      onOpenChange={(open) => !open && onClose()}
      title={<Trans id="evergreen.add_post.title">Add a published post</Trans>}
    >
      <form onSubmit={submit} className="flex flex-col gap-4" data-testid="evergreen-post-form">
        <PostChoices workspace={workspace} taken={taken} value={chosen} onChange={setChosen} />
        {write.refused === null ? null : <Refusal error={write.refused} />}
        <Footer
          submit
          busy={write.busy}
          blocked={chosen === ""}
          label={<Trans id="evergreen.add_post.submit">Add to pool</Trans>}
          testId="evergreen-post-submit"
          onClose={onClose}
        />
      </form>
    </Dialog>
  );
}

export const remove = (path: string) => request(z.undefined(), path, { method: "DELETE", envelope: false });
