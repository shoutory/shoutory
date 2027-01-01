import { Trans, useLingui } from "@lingui/react/macro";
import { type ReactNode, type Ref, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { ApiError } from "../http/client";
import { OfflineBanner, useOnline } from "../shell/offline-banner";
import { Button, type ButtonRank } from "../ui/button";

// When `step` changes, focus moves to the heading, so a screen reader is told the page changed. A step that arrives
// with an error keeps focus on the error.
export function AuthFrame({
  title,
  step,
  holdFocus = false,
  children,
}: {
  title: ReactNode;
  step?: string;
  holdFocus?: boolean;
  children: ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const shown = useRef(step);
  useEffect(() => {
    if (shown.current === step) return;
    shown.current = step;
    if (!holdFocus) heading.current?.focus();
  }, [step, holdFocus]);
  return (
    <main id="main" className="mx-auto flex w-full max-w-md flex-col gap-5 px-5 py-10">
      <OfflineBanner />
      <span translate="no" className="font-heading text-lg">
        Shoutory
      </span>
      <h1 ref={heading} tabIndex={-1} className="font-heading text-2xl outline-offset-4">
        {title}
      </h1>
      {children}
      <Link to="/about" className="min-h-6 pointer-coarse:min-h-11 self-start text-link underline">
        <Trans id="system.about.link">About Shoutory</Trans>
      </Link>
    </main>
  );
}

// The token leaves the address as soon as it is read, so a reloaded page has none and the link may still be good.
export function BadLink({ action, reloaded }: { action: ReactNode; reloaded: boolean }) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="font-heading text-xl">
        <Trans id="auth.bad_link.what">This link cannot be used</Trans>
      </h2>
      <p>
        {reloaded ? (
          <Trans id="auth.bad_link.reloaded">
            If you reloaded this page, open it again from the mail. We can also send a new one.
          </Trans>
        ) : (
          <Trans id="auth.bad_link.meaning">
            It may have expired or been used already. We can send a new one.
          </Trans>
        )}
      </p>
      {action}
    </section>
  );
}

// One thing at a time under a name: a press while another runs is ignored (Enter in a field submits even when the
// button is aria-disabled), and the refusal of the last one is kept to be shown.
export function useActions(onFailure?: (error: ApiError) => void) {
  const running = useRef(false);
  const online = useOnline();
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<ApiError | null>(null);
  async function run(name: string, act: () => Promise<void>) {
    if (running.current || !online) return;
    running.current = true;
    setBusy(name);
    setFailure(null);
    try {
      await act();
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      onFailure?.(error);
      setFailure(error);
    } finally {
      running.current = false;
      setBusy(null);
    }
  }
  return { run, busy, failure, online, reset: () => setFailure(null) };
}

// The same for a form or a button that does one thing.
export function useAction(act: () => Promise<void>, onFailure?: (error: ApiError) => void) {
  const actions = useActions(onFailure);
  return {
    run: () => actions.run("action", act),
    pending: actions.busy !== null,
    failure: actions.failure,
    online: actions.online,
    reset: actions.reset,
  };
}

export function SubmitButton({
  pending,
  online,
  children,
  ref,
  testId,
  unavailable,
  className,
  rank,
}: {
  pending: boolean;
  online: boolean;
  children: ReactNode;
  ref?: Ref<HTMLButtonElement>;
  testId?: string;
  /** Why the button cannot be pressed yet, when something it needs has not arrived. */
  unavailable?: string;
  className?: string;
  /** `quiet` for a form that is not the page's main action. */
  rank?: ButtonRank;
}) {
  const { t } = useLingui();
  const offline = t({ id: "auth.offline", message: "You are offline. This needs the server." });
  const reason = online ? unavailable : offline;
  return (
    <Button
      type="submit"
      busy={pending}
      aria-disabled={pending || !online || unavailable !== undefined}
      {...(reason === undefined ? {} : { reason })}
      {...(ref ? { ref } : {})}
      {...(testId ? { "data-testid": testId } : {})}
      {...(className ? { className } : {})}
      {...(rank ? { rank } : {})}
    >
      {children}
    </Button>
  );
}
