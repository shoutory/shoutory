import { Trans } from "@lingui/react/macro";
import type { ReactNode } from "react";
import { type ApiError, outcomeUnknown } from "../../http/client";
import { ErrorPanel } from "../../ui/error-panel";

/** A change of a channel that did not answer well. Where the answer was lost, it is not said to have failed. */
export function ChangeFailure({
  error,
  what,
  testId,
  id,
}: {
  error: ApiError;
  /** What did not happen, said only of a refusal. */
  what: ReactNode;
  testId: string;
  id?: string;
}) {
  const unknown = {
    what: <Trans id="channels.unknown.what">We could not tell what happened</Trans>,
    meaning: <Trans id="channels.unknown.meaning">Reload the page to see the channel as it is now.</Trans>,
  };
  return (
    <ErrorPanel
      error={error}
      {...(outcomeUnknown(error) ? unknown : { what })}
      testId={testId}
      {...(id ? { id } : {})}
    />
  );
}
