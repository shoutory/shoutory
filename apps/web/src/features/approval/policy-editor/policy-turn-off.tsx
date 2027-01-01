import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { approvalTurnOffAnswer } from "@shoutory/core/approval/policy";
import { useEffect, useState } from "react";
import { ApiError, request } from "../../../http/client";
import { formatNumber } from "../../../i18n/i18n";
import { useOnline } from "../../../shell/offline-banner";
import { Button } from "../../../ui/button";
import { Dialog } from "../../../ui/dialog";
import { ErrorPanel } from "../../../ui/error-panel";
import { LoadingStatus } from "../../../ui/loading-status";
import { useFormatPrefs } from "../../../ui/localized";

const post = (path: string, body: { expected_version: number; confirm: boolean }) =>
  request(approvalTurnOffAnswer, path, { method: "POST", body });

interface Counts {
  /** Posts that will publish at their time. */
  waiting: number;
  /** Posts that go back to draft. */
  drafted: number;
}

function Impact({ waiting, drafted }: Counts) {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  const shown = formatNumber(waiting, prefs);
  const returned = formatNumber(drafted, prefs);
  return (
    <div className="flex flex-col gap-2">
      {waiting > 0 || drafted === 0 ? (
        <p data-testid="approval-waiting">
          {t({
            id: "approval.off.waiting",
            message: plural(waiting, {
              0: "No posts are waiting for approval. New posts will publish without it.",
              one: "1 post waiting for approval will no longer need it and will publish at its time. Review it first.",
              other: `${shown} posts waiting for approval will no longer need it and will publish at their time. Review them first.`,
            }),
          })}
        </p>
      ) : null}
      {drafted > 0 ? (
        <p data-testid="approval-drafted">
          {t({
            id: "approval.off.drafted",
            message: plural(drafted, {
              one: "1 post sent for approval, or written by an agent that needs approval, will go back to draft.",
              other: `${returned} posts sent for approval, or written by an agent that needs approval, will go back to draft.`,
            }),
          })}
        </p>
      ) : null}
      <p data-testid="approval-direct">
        <Trans id="approval.off.direct">
          Members whose posts need approval, and their apps, will publish without it. Agents that need a
          person's approval still wait for an Owner or Admin.
        </Trans>
      </p>
      <p>
        <Trans id="approval.off.final">
          This cannot be undone. To use approval again you set up its steps again.
        </Trans>
      </p>
    </div>
  );
}

function Failure({ error, onRetry }: { error: ApiError; onRetry: () => void }) {
  const stale = error.details?.reason === "version_changed";
  return (
    <ErrorPanel
      focusOnMount
      error={error}
      what={
        stale ? (
          <Trans id="approval.off.stale">Someone changed the approval rules first</Trans>
        ) : (
          <Trans id="approval.off.failed">We could not turn approval off</Trans>
        )
      }
      onRetry={onRetry}
    />
  );
}

// The count is read with `confirm: false`, which changes nothing; only a second call with `confirm: true` turns it off.
function useTurnOff(workspace: string, version: number, onDone: () => void) {
  const [counts, setCounts] = useState<Counts | null>(null);
  const [failed, setFailed] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const path = `/api/v1/workspaces/${workspace}/approval-policy/deactivate`;
  useEffect(() => {
    let current = true;
    void attempt;
    post(path, { expected_version: version, confirm: false }).then(
      (answer) => current && setCounts({ waiting: answer.waiting, drafted: answer.drafted }),
      (error: unknown) => {
        if (!(error instanceof ApiError)) throw error;
        if (current) setFailed(error);
      },
    );
    return () => {
      current = false;
    };
  }, [path, version, attempt]);
  const confirm = async () => {
    if (busy) return;
    setBusy(true);
    setFailed(null);
    try {
      await post(path, { expected_version: version, confirm: true });
      onDone();
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setFailed(error);
      setBusy(false);
    }
  };
  return { counts, failed, busy, confirm, retry: () => setAttempt(attempt + 1) };
}

/** Asks the server how many posts are waiting before anything is turned off, then turns approval off only on a second press. */
export function TurnOffDialog({
  workspace,
  version,
  onClose,
  onDone,
}: {
  workspace: string;
  version: number;
  onClose: () => void;
  onDone: () => void;
}) {
  const online = useOnline();
  const { counts, failed, busy, confirm, retry } = useTurnOff(workspace, version, onDone);
  return (
    <Dialog
      isOpen
      role="alertdialog"
      locked={busy}
      onOpenChange={(open) => !open && onClose()}
      title={<Trans id="approval.off.title">Turn approval off?</Trans>}
    >
      <div className="flex flex-col gap-4" data-testid="approval-off-dialog">
        {failed ? (
          <Failure error={failed} onRetry={() => (counts === null ? retry() : void confirm())} />
        ) : null}
        {counts === null && !failed ? (
          <LoadingStatus
            shape="rows"
            label={<Trans id="approval.off.loading">Counting the posts that are waiting</Trans>}
            retry={retry}
          />
        ) : null}
        {counts === null ? null : <Impact {...counts} />}
        <div className="flex flex-wrap justify-end gap-3">
          <Button onPress={onClose} aria-disabled={busy}>
            <Trans id="approval.cancel">Cancel</Trans>
          </Button>
          <Button
            rank="primary"
            data-testid="approval-off-confirm"
            busy={busy}
            onPress={() => void confirm()}
            {...(counts === null || busy || !online ? { "aria-disabled": true as const } : {})}
          >
            <Trans id="approval.off.confirm">Turn approval off</Trans>
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
