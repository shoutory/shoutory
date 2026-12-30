import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { z } from "zod";
import { useStepUp } from "../../../auth/step-up";
import { request } from "../../../http/client";
import { Button } from "../../../ui/button";
import { ConfirmChange, changeCopy, useChange } from "../../../ui/change-actions";
import { ErrorPanel } from "../../../ui/error-panel";
import { useReadAfterFailure } from "../keys/use-read-after-failure";
import { aiPath } from "./usage-data";
import type { Offline } from "./words";

interface Props {
  readonly workspace: string;
  readonly offline: Offline;
  readonly saved: () => Promise<void>;
  readonly failed: () => void;
  /** The button pressed is gone once the switch has moved, so the focus goes to the section's heading. */
  readonly moved: () => void;
}

const post = (workspace: string, to: "on" | "off") =>
  request(z.unknown(), `${aiPath(workspace)}/${to}`, { method: "POST", envelope: false });

function TurnOff({ workspace, offline, saved, failed, moved }: Props) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  const after = useReadAfterFailure(failed);
  return (
    <div>
      <Button data-testid="ai-turn-off" {...offline.describes} onPress={() => setOpen(true)}>
        <Trans id="ai.usage.turn_off">Turn AI off</Trans>
      </Button>
      <ConfirmChange
        title={<Trans id="ai.usage.turn_off">Turn AI off</Trans>}
        label={<Trans id="ai.usage.turn_off">Turn AI off</Trans>}
        dismiss={<Trans id="ai.usage.keep_on">Keep AI on</Trans>}
        isOpen={open}
        offlineReason={t({ id: "ai.usage.offline", message: "You are offline. Nothing was changed." })}
        onClose={() => {
          setOpen(false);
          after.closed();
        }}
        onFailure={after.failed}
        onDone={moved}
        run={async () => {
          await post(workspace, "off");
          await saved();
        }}
      >
        <Trans id="ai.usage.off_impact">
          No new AI request will be sent from this workspace. Keys and usage stay. Only an Owner can turn it
          on again.
        </Trans>
      </ConfirmChange>
    </div>
  );
}

function TurnOn({ workspace, offline, saved, failed, moved, owner }: Props & { owner: boolean }) {
  const { t } = useLingui();
  const stepUp = useStepUp();
  const action = useChange(async () => {
    await stepUp(() => post(workspace, "on"));
    await saved();
    moved();
  }, failed);
  const notOwner = t({ id: "ai.usage.owner_only", message: "Only an Owner can turn AI on again." });
  return (
    <div className="flex flex-col items-start gap-3">
      <p data-testid="ai-off">
        <Trans id="ai.usage.off">AI is off in this workspace.</Trans>
      </p>
      {action.failure ? (
        <ErrorPanel focusOnMount error={action.failure} {...changeCopy(action.failure)} />
      ) : null}
      <Button
        data-testid="ai-turn-on"
        busy={action.pending}
        {...(owner ? offline.describes : { "aria-disabled": true, reason: notOwner })}
        onPress={() => void action.run()}
      >
        <Trans id="ai.usage.turn_on">Turn AI on</Trans>
      </Button>
    </div>
  );
}

/** Off is one confirmation away for whoever manages the settings; on again is the Owner's, confirmed as them. */
export function AiSwitch({ enabled, owner, ...props }: Props & { enabled: boolean; owner: boolean }) {
  return enabled ? <TurnOff {...props} /> : <TurnOn {...props} owner={owner} />;
}
