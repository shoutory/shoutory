import { Trans, useLingui } from "@lingui/react/macro";
import { type MouseEvent, useState } from "react";
import { ApiError, requestFile } from "../../http/client";
import { useSignIn } from "../../session/use-sign-in";
import { ErrorPanel } from "../../ui/error-panel";
import { saveFile } from "../../ui/save-file";

// The file is read here first, so that a refusal is said on the screen rather than saved as the file.
function useExport(href: string) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  const expired = useSignIn();
  const press = async (event: MouseEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      saveFile(await requestFile(href), "shoutory-posts.csv");
    } catch (failure) {
      if (!(failure instanceof ApiError)) throw failure;
      if (failure.state === "session_expired") expired();
      else setError(failure);
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, press };
}

/** The posts of the filter in force as a file in the import's own columns. */
export function PostsExport({ ws, query }: { ws: string; query: URLSearchParams }) {
  const { i18n } = useLingui();
  const asked = new URLSearchParams(query);
  asked.set("language", i18n.locale);
  const href = `/api/v1/workspaces/${ws}/posts-csv?${asked}`;
  const { busy, error, press } = useExport(href);
  return (
    <div className="flex flex-col items-start gap-2">
      <a
        href={href}
        data-testid="posts-export"
        aria-busy={busy}
        onClick={press}
        className="inline-flex min-h-10 pointer-coarse:min-h-11 items-center text-link underline"
      >
        <Trans id="posts.export">Export as CSV</Trans>
      </a>
      <p className="text-sm text-text-muted">
        <Trans id="posts.export.note">
          Importing the file makes new posts and does not change these. A draft has no time, so importing it
          to schedule gives it a queue slot, and importing it as drafts keeps it a draft.
        </Trans>
      </p>
      {error ? (
        <ErrorPanel
          testId="posts-export-failed"
          what={<Trans id="posts.export.failed">We could not make the file.</Trans>}
          error={error}
        />
      ) : null}
    </div>
  );
}
