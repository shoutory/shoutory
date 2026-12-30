import { Trans } from "@lingui/react/macro";
import { type ReactNode, useEffect } from "react";
import { useBlocker } from "react-router";
import { Button } from "./button";
import { Dialog } from "./dialog";

/**
 * A change that is not saved stays on screen until the person chooses: the browser asks on a reload, and a move to
 * another page of the app asks here.
 */
export function LeaveGuard({ dirty, body, testId }: { dirty: boolean; body: ReactNode; testId: string }) {
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) => dirty && currentLocation.pathname !== nextLocation.pathname,
  );
  useEffect(() => {
    if (!dirty) return;
    const ask = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", ask);
    return () => window.removeEventListener("beforeunload", ask);
  }, [dirty]);
  if (blocker.state !== "blocked") return null;
  return (
    <Dialog
      isOpen
      role="alertdialog"
      onOpenChange={(open) => !open && blocker.reset()}
      title={<Trans id="approval.leave.title">Leave without saving?</Trans>}
    >
      <div className="flex flex-col gap-4" data-testid={`${testId}-dialog`}>
        <p>{body}</p>
        <div className="flex flex-wrap justify-end gap-3">
          <Button data-testid={`${testId}-stay`} onPress={() => blocker.reset()}>
            <Trans id="approval.leave.stay">Keep editing</Trans>
          </Button>
          <Button data-testid={`${testId}-go`} onPress={() => blocker.proceed()}>
            <Trans id="approval.leave.go">Leave</Trans>
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
