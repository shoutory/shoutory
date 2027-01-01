import { Trans } from "@lingui/react/macro";
import { useState } from "react";
import { useAction } from "../../auth/auth-frame";
import { request } from "../../http/client";
import { Button } from "../../ui/button";
import { Dialog } from "../../ui/dialog";
import { SrName } from "../../ui/dir-text";
import { accepted, EffectButton, type Place, Refusal } from "../posts/post-effects";
import type { Approval } from "./board-data";

/**
 * Withdraws the request that holds a post in review; what was waiting on it goes back to draft. The route carries no
 * key and answers a resend by state, so a second press after a lost answer is told it is already closed.
 */
export function WithdrawButton({
  ws,
  approval,
  name,
  place,
}: {
  ws: string;
  approval: Approval;
  name: string;
  place: Place;
}) {
  const changesPublished = approval.kind === "edit" || approval.kind === "delete";
  const [open, setOpen] = useState(false);
  const call = useAction(
    async () => {
      await request(accepted, `/api/v1/workspaces/${ws}/approval-requests/${approval.request_id}/withdraw`, {
        method: "POST",
      });
      setOpen(false);
      place.refresh();
      place.say(<Trans id="board.withdraw.done">The request is withdrawn.</Trans>);
      place.settled?.();
    },
    (error) => error.status === 409 && place.refresh(),
  );
  const close = () => {
    call.reset();
    setOpen(false);
  };
  return (
    <>
      <Button data-testid="board-withdraw" onPress={() => setOpen(true)}>
        <Trans id="board.withdraw.open">Withdraw request</Trans>
        <SrName>{name}</SrName>
      </Button>
      <Dialog
        role="alertdialog"
        isOpen={open}
        locked={call.pending}
        onOpenChange={(next) => !next && !call.pending && close()}
        title={<Trans id="approval.withdraw.title">Withdraw this request</Trans>}
      >
        <p data-testid="board-withdraw-impact">
          {changesPublished ? (
            <Trans id="approval.withdraw.impact_change">
              The request closes and the published post stays as it is. Nothing is deleted.
            </Trans>
          ) : (
            <Trans id="board.withdraw.impact">
              The request closes and what was waiting is not published. It goes back to draft until it is
              scheduled again. Nothing is deleted.
            </Trans>
          )}
        </p>
        {call.failure ? <Refusal error={call.failure} place={place} /> : null}
        <div className="flex flex-wrap gap-3">
          <EffectButton rank="primary" call={call} testId="board-withdraw-confirm">
            <Trans id="approval.withdraw.confirm">Withdraw</Trans>
          </EffectButton>
          <Button data-testid="board-withdraw-cancel" aria-disabled={call.pending} onPress={close}>
            <Trans id="board.withdraw.cancel">Cancel</Trans>
          </Button>
        </div>
      </Dialog>
    </>
  );
}
