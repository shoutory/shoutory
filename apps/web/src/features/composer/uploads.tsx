import { Trans } from "@lingui/react/macro";
import { createContext, type ReactNode, useContext, useEffect, useState } from "react";
import { useBlocker } from "react-router";
import { Button } from "../../ui/button";
import { Dialog } from "../../ui/dialog";
import { DirText } from "../../ui/dir-text";
import { keepPlace } from "../../ui/keep-place";
import { type Entry, useUploader } from "./media-state";

const Uploader = createContext<ReturnType<typeof useUploader> | null>(null);

/** One uploader above the tabs: opening another tab loses no file, no failure and no warning about leaving. */
export function UploaderAbove({ workspace, children }: { workspace: string; children: ReactNode }) {
  // Each file says where it goes when it is picked.
  const uploader = useUploader(workspace, () => undefined);
  return <Uploader value={uploader}>{children}</Uploader>;
}

export function useUploaderAbove() {
  const uploader = useContext(Uploader);
  if (!uploader) throw new Error("no uploader above this screen");
  return uploader;
}

// Refusals that the same file would meet again, so no retry is offered for them.
const FINAL: ReadonlySet<unknown> = new Set(["heic_unsupported", "unsupported_type"]);

// Mounted while a file is being sent or the question is open: the browser asks on a reload or a close, and a move inside
// the app asks here. A replaced address is the page saving itself, not the person leaving.
function LeaveWhileSending({
  sending,
  failed,
  onAsking,
}: {
  sending: boolean;
  failed: boolean;
  onAsking: (open: boolean) => void;
}) {
  const blocker = useBlocker(
    ({ currentLocation, nextLocation, historyAction }) =>
      historyAction !== "REPLACE" && currentLocation.pathname !== nextLocation.pathname,
  );
  useEffect(() => {
    if (!sending) return;
    const ask = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", ask);
    return () => window.removeEventListener("beforeunload", ask);
  }, [sending]);
  const asking = blocker.state === "blocked";
  useEffect(() => onAsking(asking), [asking, onAsking]);
  // The upload ended under the question. The move goes on only when every file was sent: a failure has to be seen.
  useEffect(() => {
    if (sending || blocker.state !== "blocked") return;
    if (failed) blocker.reset();
    else blocker.proceed();
  }, [sending, failed, blocker]);
  if (!sending || !asking) return null;
  return (
    <Dialog
      isOpen
      role="alertdialog"
      onOpenChange={(open) => !open && blocker.reset()}
      title={<Trans id="composer.upload.leave.title">Leave while a file is uploading?</Trans>}
    >
      <div className="flex flex-col gap-4">
        <p>
          <Trans id="composer.upload.leave.body">If you leave now, the file may not be added.</Trans>
        </p>
        <div className="flex flex-wrap justify-end gap-3">
          <Button data-testid="upload-leave-stay" onPress={() => blocker.reset()}>
            <Trans id="composer.upload.leave.stay">Keep uploading</Trans>
          </Button>
          <Button data-testid="upload-leave-go" onPress={() => blocker.proceed()}>
            <Trans id="composer.upload.leave.go">Leave</Trans>
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

function Failure({ entry, onRetry }: { entry: Entry; onRetry: (key: number) => void }) {
  const reason = entry.error?.details?.reason;
  return (
    <>
      {reason === "heic_unsupported" ? (
        <span role="alert" data-testid="upload-heic">
          <Trans id="composer.upload.heic">
            HEIC photos are not supported. Export this photo as JPEG and upload that. On an iPhone, choose
            Settings, Camera, Formats, Most Compatible to take new photos as JPEG.
          </Trans>
        </span>
      ) : null}
      {reason === "unsupported_type" ? (
        <span role="alert" data-testid="upload-type">
          <Trans id="composer.upload.type">
            Only photos and videos can be uploaded. Choose another file.
          </Trans>
        </span>
      ) : null}
      {FINAL.has(reason) ? null : (
        <span ref={keepPlace} className="flex flex-wrap items-center gap-3" role="alert">
          <Trans id="composer.upload.failed">This file was not sent. Nothing was added.</Trans>
          <Button data-testid="upload-retry" onPress={() => onRetry(entry.key)}>
            <Trans id="composer.upload.retry">Try again</Trans>
          </Button>
        </span>
      )}
    </>
  );
}

function Row({ entry, onRetry }: { entry: Entry; onRetry: (key: number) => void }) {
  return (
    <li data-testid="upload-entry" data-status={entry.status} className="flex flex-col gap-1">
      <DirText>{entry.name}</DirText>
      {entry.status === "uploading" ? (
        <span className="flex items-center gap-2">
          <progress value={entry.percent} max={100} aria-label={entry.name} />
          <Trans id="composer.upload.percent">{entry.percent}% sent</Trans>
        </span>
      ) : null}
      {entry.status === "done" && !entry.duplicate ? (
        <span>
          <Trans id="composer.upload.done">Sent</Trans>
        </span>
      ) : null}
      {entry.status === "done" && entry.duplicate ? (
        <span data-testid="upload-duplicate">
          <Trans id="composer.upload.duplicate">Already in your library</Trans>
        </span>
      ) : null}
      {entry.status === "failed" ? <Failure entry={entry} onRetry={onRetry} /> : null}
    </li>
  );
}

/** Each file being sent, with its progress, and why one was not sent. */
export function Uploads({ entries, onRetry }: { entries: readonly Entry[]; onRetry: (key: number) => void }) {
  const [asking, setAsking] = useState(false);
  if (entries.length === 0) return null;
  const sending = entries.some((entry) => entry.status === "uploading");
  const failed = entries.some((entry) => entry.status === "failed");
  return (
    <>
      {sending || asking ? (
        <LeaveWhileSending sending={sending} failed={failed} onAsking={setAsking} />
      ) : null}
      <ul className="flex flex-col gap-2" aria-live="polite">
        {entries.map((entry) => (
          <Row key={entry.key} entry={entry} onRetry={onRetry} />
        ))}
      </ul>
    </>
  );
}
