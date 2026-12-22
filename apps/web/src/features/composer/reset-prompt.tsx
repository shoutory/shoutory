import { Trans } from "@lingui/react/macro";
import { useEffect, useRef } from "react";
import { Button } from "../../ui/button";

// The server said that this change would end an approval. The prompt is an alert that takes the focus, so a screen
// reader announces it and a keyboard user lands on it, and Cancel closes it without sending anything.
export function ResetPrompt({ onCancel }: { onCancel: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => box.current?.focus(), []);
  return (
    <div
      ref={box}
      tabIndex={-1}
      role="alert"
      data-testid="approval-reset-note"
      className="flex flex-col gap-2"
    >
      <p>
        <Trans id="composer.publish.reset">
          This change will ask for approval again. Press the button once more to confirm.
        </Trans>
      </p>
      <div>
        <Button data-testid="approval-reset-cancel" onPress={onCancel}>
          <Trans id="composer.publish.reset_cancel">Cancel</Trans>
        </Button>
      </div>
    </div>
  );
}
