import { Trans } from "@lingui/react/macro";
import { useState } from "react";
import { ApiError } from "../../../http/client";
import { Button } from "../../../ui/button";
import { DirText } from "../../../ui/dir-text";
import { ErrorPanel } from "../../../ui/error-panel";

/** The answer to a refused save, in the four parts a refusal has: what failed, what it means, what to do. */
export function SaveFailure({ error }: { error: ApiError }) {
  return (
    <ErrorPanel
      focusOnMount
      error={error}
      what={<Trans id="composer.helpers.save_failed.what">We could not save this</Trans>}
      meaning={
        error.code === "conflict" ? (
          <Trans id="composer.helpers.save_failed.conflict">
            This name is already used, or it was changed by someone else. Nothing was changed. Use another
            name.
          </Trans>
        ) : (
          <Trans id="composer.helpers.save_failed.meaning">
            Nothing was changed. Check the fields and try again.
          </Trans>
        )
      }
    />
  );
}

/** A list that could not be read, with a retry where trying again can help. */
export function LoadFailure({ error, onRetry }: { error: ApiError; onRetry: () => void }) {
  return (
    <ErrorPanel
      error={error}
      onRetry={onRetry}
      what={<Trans id="composer.helpers.load_failed.what">We could not load this list</Trans>}
      meaning={<Trans id="composer.helpers.load_failed.meaning">Nothing was changed. Try again.</Trans>}
    />
  );
}

/** Asks before something saved is deleted, and says what stays. */
export function DeleteAsk({
  name,
  onConfirm,
  onCancel,
}: {
  name: string;
  onConfirm: () => Promise<void>;
  onCancel: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ApiError | null>(null);
  const confirm = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await onConfirm();
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setFailure(error);
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-col gap-3" data-testid="helper-delete-ask">
      <p>
        <Trans id="composer.helpers.delete.ask">
          Delete <DirText>{name}</DirText>? Posts that already use it keep their text.
        </Trans>
      </p>
      {failure ? (
        <ErrorPanel
          error={failure}
          what={<Trans id="composer.helpers.delete_failed.what">We could not delete this</Trans>}
          meaning={<Trans id="composer.helpers.delete_failed.meaning">Nothing was changed. Try again.</Trans>}
        />
      ) : null}
      <div className="flex flex-wrap gap-3">
        <Button
          data-testid="helper-delete-confirm"
          busy={busy}
          aria-disabled={busy}
          onPress={() => void confirm()}
        >
          <Trans id="composer.helpers.delete">Delete</Trans>
        </Button>
        <Button data-testid="helper-delete-cancel" onPress={onCancel}>
          <Trans id="composer.helpers.cancel">Cancel</Trans>
        </Button>
      </div>
    </div>
  );
}
