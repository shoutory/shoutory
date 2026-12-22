import { Trans } from "@lingui/react/macro";
import { useState } from "react";
import { Checkbox } from "react-aria-components";
import { Box } from "../../../ui/box";
import { Button } from "../../../ui/button";
import { Dialog } from "../../../ui/dialog";

// The secret lives in the caller's state and this dialog only; closing it drops the secret for good.
export function SecretShown({
  secret,
  unresolved,
  onDone,
}: {
  secret: string;
  /** The saved address does not resolve yet. */
  unresolved: boolean;
  onDone: () => void;
}) {
  const [stored, setStored] = useState(false);
  const [copy, setCopy] = useState<"idle" | "done" | "failed">("idle");
  const copySecret = async () => {
    try {
      await navigator.clipboard.writeText(secret);
      setCopy("done");
    } catch {
      setCopy("failed");
    }
  };
  return (
    <Dialog
      isOpen
      locked
      onOpenChange={() => undefined}
      title={<Trans id="webhooks.secret.title">Signing secret</Trans>}
    >
      <div className="flex flex-col gap-4" data-testid="webhook-secret-shown">
        <p role="status">
          <Trans id="webhooks.secret.intro">
            The secret is shown only now and is gone after you close this. Copy it and keep it somewhere safe.
          </Trans>
        </p>
        <code
          dir="ltr"
          data-testid="webhook-secret"
          className="block break-all rounded-md bg-surface-muted p-3"
        >
          {secret}
        </code>
        {unresolved ? (
          <p className="text-sm text-text-muted" data-testid="webhook-unresolved">
            <Trans id="webhooks.secret.unresolved">
              The address could not be resolved yet. It is saved; send a test event once it exists.
            </Trans>
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-3">
          <Button data-testid="webhook-copy" onPress={() => void copySecret()}>
            <Trans id="webhooks.secret.copy">Copy secret</Trans>
          </Button>
          <span role="status" className="text-sm">
            {copy === "done" ? <Trans id="webhooks.secret.copied">Copied.</Trans> : null}
            {copy === "failed" ? (
              <Trans id="webhooks.secret.copy_failed">
                It could not be copied. Select the secret above and copy it by hand.
              </Trans>
            ) : null}
          </span>
        </div>
        <Checkbox
          isSelected={stored}
          onChange={setStored}
          data-testid="webhook-stored"
          className="group flex min-h-6 pointer-coarse:min-h-11 items-center gap-3 outline-none"
        >
          <Box />
          <Trans id="webhooks.secret.stored">I stored it</Trans>
        </Checkbox>
        <div className="flex justify-end">
          <Button data-testid="webhook-secret-done" aria-disabled={!stored} onPress={onDone}>
            <Trans id="webhooks.secret.done">Done</Trans>
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
