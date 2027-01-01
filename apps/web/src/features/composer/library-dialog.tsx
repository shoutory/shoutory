import { Trans } from "@lingui/react/macro";
import { useEffect, useState } from "react";
import { z } from "zod";
import { ApiError, request } from "../../http/client";
import { Button } from "../../ui/button";
import { Dialog } from "../../ui/dialog";
import { DirText } from "../../ui/dir-text";
import { ErrorPanel } from "../../ui/error-panel";
import { keepPlace } from "../../ui/keep-place";
import { LoadingStatus } from "../../ui/loading-status";
import { type Media, mediaSchema } from "../media/media";
import { useStateWord } from "./media-state";

const pageSchema = z.object({
  data: z.array(mediaSchema),
  meta: z.object({ next_cursor: z.string().nullable() }),
});

type Listed =
  | { status: "loading" }
  | { status: "failed"; error: ApiError }
  | { status: "ready"; rows: Media[]; next: string | null; error?: ApiError };

function Loading({ retry }: { retry: () => void }) {
  return <LoadingStatus shape="cards" label={<Trans id="system.loading">Loading</Trans>} retry={retry} />;
}

function ListFailure({ error, onRetry }: { error: ApiError; onRetry?: () => void }) {
  return (
    <ErrorPanel
      // The button that asked may be gone with the failure, so the error takes the focus.
      focusOnMount
      error={error}
      what={<Trans id="composer.library.failed.what">We could not load your files</Trans>}
      {...(onRetry ? { onRetry } : {})}
    />
  );
}

interface FilesProps {
  rows: readonly Media[];
  chosen: readonly string[];
  onAdd: (row: Media) => void;
}

function Files({ rows, chosen, onAdd }: FilesProps) {
  const stateWord = useStateWord();
  return (
    <ul className="flex max-h-80 flex-col gap-2 overflow-auto">
      {rows.map((row) => (
        <li key={row.id} className="flex flex-wrap items-center gap-3">
          <span className="flex min-w-0 flex-col">
            <DirText>{row.file_name}</DirText>
            <span className="text-sm text-text-muted">{stateWord(row.state)}</span>
          </span>
          <Button
            data-testid="library-add"
            aria-disabled={row.state !== "ready" || chosen.includes(row.id)}
            onPress={() => onAdd(row)}
          >
            <Trans id="composer.library.add">Add</Trans>
          </Button>
        </li>
      ))}
    </ul>
  );
}

/** The workspace's files, to pick from; a file still being checked or processed is listed but cannot be added yet. */
export function LibraryDialog({
  workspace,
  chosen,
  onAdd,
  onClose,
}: {
  workspace: string;
  chosen: readonly string[];
  onAdd: (row: Media) => void;
  onClose: () => void;
}) {
  const [listed, setListed] = useState<Listed>({ status: "loading" });
  const base = `/api/v1/workspaces/${workspace}/media?limit=50`;
  const read = (cursor?: string) =>
    request(pageSchema, cursor ? `${base}&cursor=${cursor}` : base, { envelope: false });
  const failed = (error: unknown) => {
    if (!(error instanceof ApiError)) throw error;
    // Files already listed stay listed: the failure is said under them.
    setListed((now) => (now.status === "ready" ? { ...now, error } : { status: "failed", error }));
  };
  const [attempt, setAttempt] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the first page is read when the dialog opens and again on Retry
  useEffect(() => {
    read().then(
      (page) => setListed({ status: "ready", rows: page.data, next: page.meta.next_cursor }),
      failed,
    );
  }, [attempt]);
  const more = (now: Listed & { status: "ready" }) =>
    read(now.next ?? undefined).then(
      (page) =>
        setListed({ status: "ready", rows: [...now.rows, ...page.data], next: page.meta.next_cursor }),
      failed,
    );
  return (
    <Dialog
      isOpen
      onOpenChange={(open) => !open && onClose()}
      title={<Trans id="composer.library.title">Choose from your files</Trans>}
    >
      <div data-testid="library-dialog" className="flex flex-col gap-3">
        {listed.status === "loading" ? <Loading retry={() => setAttempt((now) => now + 1)} /> : null}
        {listed.status === "failed" ? <ListFailure error={listed.error} /> : null}
        {listed.status === "ready" && listed.rows.length === 0 ? (
          <p>
            <Trans id="composer.library.empty">There are no files yet. Upload one first.</Trans>
          </p>
        ) : null}
        {listed.status === "ready" ? <Files rows={listed.rows} chosen={chosen} onAdd={onAdd} /> : null}
        {listed.status === "ready" && listed.error ? (
          <ListFailure error={listed.error} onRetry={() => void more(listed)} />
        ) : null}
        {listed.status === "ready" && !listed.error && listed.next !== null ? (
          <div ref={keepPlace} className="contents">
            <Button onPress={() => void more(listed)}>
              <Trans id="composer.library.more">Show more</Trans>
            </Button>
          </div>
        ) : null}
        <Button onPress={onClose}>
          <Trans id="composer.library.close">Close</Trans>
        </Button>
      </div>
    </Dialog>
  );
}
