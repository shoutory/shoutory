import { Trans } from "@lingui/react/macro";
import type { ReactNode } from "react";
import { DirText } from "../../ui/dir-text";

/** The person who decided, with the app an agent decided through on their behalf, where one did. */
export function ThroughApp({ who, via }: { who: ReactNode; via: string | null | undefined }) {
  if (!via) return who;
  const app = <DirText>{via}</DirText>;
  return (
    <Trans id="approval.through_app">
      {who} (through {app})
    </Trans>
  );
}
