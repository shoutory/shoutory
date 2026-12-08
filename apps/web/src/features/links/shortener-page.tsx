import { Trans } from "@lingui/react/macro";
import { useState } from "react";
import { useParams } from "react-router";
import { z } from "zod";
import { useLoad } from "../../account/use-load";
import { request } from "../../http/client";
import { ForbiddenPage, NotFoundPage } from "../../pages/system-pages";
import { isUnknownWorkspace, useShellData } from "../../shell/shell-data";
import { ErrorPanel } from "../../ui/error-panel";
import { LoadingStatus } from "../../ui/loading-status";
import { ImpactDialog } from "../labels/impact-dialog";
import { type Shortener, shortenerPath, shortenerSchema } from "./links-data";
import { ShortenerForm } from "./shortener-form";

// The one link shortener of a workspace (T-07): where to send a link, the key, and which field and answer path to use.
function ShortenerSettings({ workspace, initial }: { workspace: string; initial: Shortener }) {
  const [saved, setSaved] = useState(initial);
  const [removing, setRemoving] = useState(false);
  const [removals, setRemovals] = useState(0);
  return (
    <section className="flex flex-col gap-6" data-testid="shortener-page">
      <h1 className="font-heading text-2xl">
        <Trans id="links.shortener.title">Link shortener</Trans>
      </h1>
      <p className="max-w-xl text-text-muted">
        <Trans id="links.shortener.intro">
          Links in a post are replaced by short links when the post is scheduled. The draft keeps the link as
          you wrote it.
        </Trans>
      </p>
      <ShortenerForm
        key={removals}
        workspace={workspace}
        saved={saved}
        onSaved={setSaved}
        onDelete={() => setRemoving(true)}
      />
      {removing ? (
        <ImpactDialog
          title={<Trans id="links.shortener.delete.title">Remove the shortener?</Trans>}
          impact={
            <Trans id="links.shortener.delete.impact">
              New posts keep their long links. Short links already in scheduled posts stay.
            </Trans>
          }
          confirm={<Trans id="links.shortener.delete.confirm">Remove shortener</Trans>}
          testId="shortener-delete-confirm"
          onClose={() => setRemoving(false)}
          run={async () => {
            await request(z.undefined(), shortenerPath(workspace), { method: "DELETE", envelope: false });
            setSaved({ configured: false });
            setRemovals(removals + 1);
            setRemoving(false);
          }}
        />
      ) : null}
    </section>
  );
}

export function ShortenerPage() {
  const { ws = "" } = useParams();
  const shell = useShellData();
  const loaded = useLoad(shortenerSchema, shortenerPath(ws));
  if (isUnknownWorkspace(shell, ws)) return <NotFoundPage />;
  if (loaded.state.status === "failed") {
    if (loaded.state.error.state === "forbidden") return <ForbiddenPage />;
    return (
      <ErrorPanel
        focusOnMount
        error={loaded.state.error}
        what={<Trans id="links.shortener.load.what">We could not load the shortener settings</Trans>}
        meaning={<Trans id="links.shortener.load.meaning">Nothing was changed. Try again.</Trans>}
        onRetry={loaded.reload}
      />
    );
  }
  if (loaded.state.status === "loading") {
    return (
      <LoadingStatus
        shape="form"
        label={<Trans id="links.shortener.loading">Loading shortener settings</Trans>}
        retry={loaded.reload}
        reserve="min-h-24"
      />
    );
  }
  return <ShortenerSettings workspace={ws} initial={loaded.state.data} />;
}
