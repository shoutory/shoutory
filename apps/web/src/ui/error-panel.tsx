import { Trans } from "@lingui/react/macro";
import { type ReactNode, useEffect, useRef } from "react";
import type { ApiError } from "../http/client";
import { refusalText } from "../i18n/reason-words";
import { Button } from "./button";
import { DirText } from "./dir-text";
import { FixLink } from "./fix-link";
import { isMailNotSetUp, MailNotSetUpMeaning, MailNotSetUpTitle } from "./mail-not-set-up";
import { hasNoPassword, NoPassword } from "./no-password";

// Trying again can help when the server or the network was unavailable; a refusal of the call will answer the same.
const SERVER_ERROR = 500;
const isRetryable = (error: ApiError) =>
  error.state === "maintenance" || (error.state === "error" && error.status >= SERVER_ERROR);

function CopyReference({ id }: { id: string }) {
  if (!navigator.clipboard) return null;
  const copy = () => {
    navigator.clipboard.writeText(id).catch((error: unknown) => {
      // A refused clipboard permission is a normal answer: the id stays on screen to be copied by hand.
      if (!(error instanceof DOMException)) throw error;
    });
  };
  return (
    <Button onPress={copy}>
      <Trans id="system.error.copy">Copy</Trans>
    </Button>
  );
}

// No caller's own words fit a person who has no password to confirm with, or a server with no mail.
function wordsOf(
  own: { what: ReactNode; meaning: ReactNode },
  error: ApiError | undefined,
  operator: boolean,
): readonly [ReactNode, ReactNode] {
  if (error && hasNoPassword(error)) {
    const title = <Trans id="step_up.none.title">This needs a password to confirm</Trans>;
    return [title, <NoPassword key="none" error={error} />];
  }
  if (error && isMailNotSetUp(error)) {
    return [<MailNotSetUpTitle key="mail" />, <MailNotSetUpMeaning key="meaning" operator={operator} />];
  }
  return [own.what, refusalText(error, own.meaning)];
}

export function ErrorPanel({
  what,
  meaning,
  error,
  detail,
  onRetry,
  focusOnMount = false,
  operator = false,
  id,
  testId,
}: {
  what: ReactNode;
  /** The screen's own words, only where the entry of the refusal cannot say it. */
  meaning?: ReactNode;
  error?: ApiError;
  detail?: ReactNode;
  onRetry?: () => void;
  /** A failed submit moves focus here, so the user is told what failed. */
  focusOnMount?: boolean;
  /** Set on the signed-out screens where the reader may be the one who runs the server. */
  operator?: boolean;
  /** For a field to point at its refusal. */
  id?: string;
  testId?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [title, explanation] = wordsOf({ what, meaning }, error, operator);
  useEffect(() => {
    if (focusOnMount) ref.current?.focus();
  }, [focusOnMount]);
  return (
    <div
      ref={ref}
      id={id}
      data-testid={testId}
      tabIndex={focusOnMount ? -1 : undefined}
      role="alert"
      data-error-panel
      className="flex flex-col gap-3 rounded-md border-s-4 border-danger bg-danger-bg px-5 py-4"
    >
      <div className="text-md font-medium">{title}</div>
      <p className="text-sm">{explanation}</p>
      {error ? <FixLink error={error} /> : null}
      {onRetry && error && isRetryable(error) ? (
        <div>
          <Button onPress={onRetry}>
            <Trans id="system.error.retry">Retry</Trans>
          </Button>
        </div>
      ) : null}
      {detail || error?.requestId ? (
        <details>
          <summary className="pointer-coarse:min-h-11">
            <Trans id="system.error.details">Details</Trans>
          </summary>
          {detail}
          {error?.requestId ? (
            <div className="flex flex-wrap items-center gap-3 pt-3">
              <Trans id="system.error.reference">Reference</Trans>{" "}
              <DirText dir="ltr">{error.requestId}</DirText>
              <CopyReference id={error.requestId} />
            </div>
          ) : null}
        </details>
      ) : null}
    </div>
  );
}
