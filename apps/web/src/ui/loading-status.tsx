import { Trans } from "@lingui/react/macro";
import { type ReactNode, useEffect, useState } from "react";
import { Button } from "./button";

const SKELETON_DELAY_MS = 300;
const STILL_LOADING_MS = 10_000;

// Quiet for the first 300 ms so a fast answer never flashes, then the label, and after 10 s "Still loading" with a
// retry. The region is there from the first moment, so its reserved room never moves what follows.
export function LoadingStatus({
  label,
  retry,
  className,
}: {
  label: ReactNode;
  /** Without it the slow state offers no button. */
  retry?: () => void;
  className?: string;
}) {
  const [stage, setStage] = useState<"quiet" | "loading" | "slow">("quiet");
  useEffect(() => {
    const first = setTimeout(() => setStage("loading"), SKELETON_DELAY_MS);
    const second = setTimeout(() => setStage("slow"), STILL_LOADING_MS);
    return () => {
      clearTimeout(first);
      clearTimeout(second);
    };
  }, []);
  return (
    <div role="status" aria-busy="true" className={`flex flex-col items-start gap-3 ${className ?? ""}`}>
      {stage === "loading" ? label : null}
      {stage === "slow" ? (
        <>
          <Trans id="shell.still_loading">Still loading</Trans>
          {retry ? (
            <Button onPress={retry}>
              <Trans id="system.error.retry">Retry</Trans>
            </Button>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
