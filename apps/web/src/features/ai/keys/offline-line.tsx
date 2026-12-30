import { useLingui } from "@lingui/react/macro";
import { useId } from "react";
import { useOnline } from "../../../shell/offline-banner";

export function useOfflineWords(): string {
  const { t } = useLingui();
  return t({ id: "ai.keys.offline", message: "You are offline. Nothing was changed." });
}

/** One sentence for a group of buttons: while offline it is shown once, and each of them is described by it. */
export function useOfflineLine() {
  const online = useOnline();
  const id = useId();
  const words = useOfflineWords();
  return {
    online,
    describes: online ? {} : { "aria-describedby": id },
    line: online ? null : (
      <p id={id} className="text-sm text-text-muted">
        {words}
      </p>
    ),
  };
}

export type OfflineLine = ReturnType<typeof useOfflineLine>;
