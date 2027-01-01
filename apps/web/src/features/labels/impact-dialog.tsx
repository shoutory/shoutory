import { Trans, useLingui } from "@lingui/react/macro";
import { type ReactNode, useState } from "react";
import { ApiError } from "../../http/client";
import { useOnline } from "../../shell/offline-banner";
import { Button } from "../../ui/button";
import { Dialog } from "../../ui/dialog";
import { ErrorPanel } from "../../ui/error-panel";

// A label delete and a campaign archive both say what they change before they do it. The impact is in the list the page
// already read, so the dialog opens with it and asks once.
export function ImpactDialog({
  title,
  impact,
  confirm,
  testId,
  run,
  onClose,
  danger = false,
}: {
  /** The confirm ends something for good. */
  danger?: boolean;
  title: ReactNode;
  impact: ReactNode;
  confirm: ReactNode;
  testId: string;
  run: () => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const online = useOnline();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ApiError | null>(null);
  const go = async () => {
    setBusy(true);
    setFailure(null);
    try {
      await run();
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setFailure(error);
      setBusy(false);
    }
  };
  return (
    <Dialog isOpen role="alertdialog" locked={busy} onOpenChange={(open) => !open && onClose()} title={title}>
      <div className="flex flex-col gap-3" data-testid="impact">
        <p>{impact}</p>
        {failure === null ? null : (
          <ErrorPanel
            focusOnMount
            error={failure}
            what={<Trans id="labels.impact.failed.what">We could not do this</Trans>}
          />
        )}
        <div className="flex flex-wrap justify-end gap-3">
          <Button onPress={onClose} aria-disabled={busy}>
            <Trans id="labels.impact.cancel">Cancel</Trans>
          </Button>
          <Button
            rank={danger ? "danger" : "primary"}
            data-testid={testId}
            busy={busy}
            aria-disabled={!online || busy}
            {...(online
              ? {}
              : { reason: t({ id: "auth.offline", message: "You are offline. This needs the server." }) })}
            onPress={() => void go()}
          >
            {confirm}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
