import { Trans } from "@lingui/react/macro";
import { Button } from "../../ui/button";
import { DirText } from "../../ui/dir-text";
import type { Entry } from "./media-state";

/** Each file being sent, with its progress, and why one was not sent. */
export function Uploads({ entries, onRetry }: { entries: readonly Entry[]; onRetry: (key: number) => void }) {
  if (entries.length === 0) return null;
  return (
    <ul className="flex flex-col gap-2" aria-live="polite">
      {entries.map((entry) => (
        <li
          key={entry.key}
          data-testid="upload-entry"
          data-status={entry.status}
          className="flex flex-col gap-1"
        >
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
          {entry.status === "failed" && entry.error?.details?.reason === "heic_unsupported" ? (
            <span role="alert" data-testid="upload-heic">
              <Trans id="composer.upload.heic">
                HEIC photos are not supported. Export this photo as JPEG and upload that. On an iPhone, choose
                Settings, Camera, Formats, Most Compatible to take new photos as JPEG.
              </Trans>
            </span>
          ) : null}
          {entry.status === "failed" && entry.error?.details?.reason !== "heic_unsupported" ? (
            <span className="flex flex-wrap items-center gap-3" role="alert">
              <Trans id="composer.upload.failed">This file was not sent. Nothing was added.</Trans>
              <Button data-testid="upload-retry" onPress={() => onRetry(entry.key)}>
                <Trans id="composer.upload.retry">Try again</Trans>
              </Button>
            </span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
