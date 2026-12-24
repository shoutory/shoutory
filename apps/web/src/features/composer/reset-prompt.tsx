import { Trans } from "@lingui/react/macro";
import { type ReactNode, useEffect, useRef } from "react";
import { Button } from "../../ui/button";

interface PromptProps {
  readonly id: string;
  readonly onCancel: () => void;
  readonly children: ReactNode;
}

// The server asked for a confirmation. The prompt is an alert that takes the focus, so a screen reader announces it and
// a keyboard user lands on it, and Cancel closes it without sending anything.
function ConfirmPrompt({ id, onCancel, children }: PromptProps) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => box.current?.focus(), []);
  return (
    <div ref={box} tabIndex={-1} role="alert" data-testid={`${id}-note`} className="flex flex-col gap-2">
      <p>{children}</p>
      <div>
        <Button data-testid={`${id}-cancel`} onPress={onCancel}>
          <Trans id="composer.publish.reset_cancel">Cancel</Trans>
        </Button>
      </div>
    </div>
  );
}

export const ResetPrompt = ({ onCancel }: { onCancel: () => void }) => (
  <ConfirmPrompt id="approval-reset" onCancel={onCancel}>
    <Trans id="composer.publish.reset">
      This change will ask for approval again. Press the button once more to confirm.
    </Trans>
  </ConfirmPrompt>
);

export const HoldPrompt = ({ onCancel }: { onCancel: () => void }) => (
  <ConfirmPrompt id="hold-release" onCancel={onCancel}>
    <Trans id="composer.publish.hold">
      A client put this post on hold. Scheduling it lifts the hold. Press the button once more to confirm.
    </Trans>
  </ConfirmPrompt>
);
