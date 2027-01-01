import { Trans } from "@lingui/react/macro";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useRevalidator } from "react-router";
import type { Loaded } from "../account/use-load";
import { type ShellWords, shellCopy } from "../auth/auth-copy";
import { useAction } from "../auth/auth-frame";
import { type ApiError, uuidv7 } from "../http/client";
import { signInPath } from "../session/return-to";
import { Button } from "./button";
import { Dialog } from "./dialog";
import { ErrorPanel } from "./error-panel";
import { type LoadingShape, LoadingStatus } from "./loading-status";
import { hasNoPassword } from "./no-password";

export function useChange(run: () => Promise<void>, onFailure?: (error: ApiError) => void) {
  const navigate = useNavigate();
  const revalidator = useRevalidator();
  const { pathname } = useLocation();
  return useAction(run, (error) => {
    if (error.state === "session_expired") void navigate(signInPath(pathname));
    if (error.state === "forbidden") void revalidator.revalidate();
    onFailure?.(error);
  });
}

/**
 * One `Idempotency-Key` per submission: a retry of the same body (a double click, a dropped answer) sends the key again,
 * so the server makes one thing. A changed body is another request and gets a new key; `done` ends the submission.
 */
export function useSubmissionKey() {
  const held = useRef<{ body: string; key: string } | null>(null);
  return useMemo(
    () => ({
      keyFor(body: unknown): string {
        const text = JSON.stringify(body);
        if (held.current?.body !== text) held.current = { body: text, key: uuidv7() };
        return held.current.key;
      },
      done() {
        held.current = null;
      },
    }),
    [],
  );
}

export function useHeadingFocus() {
  const ref = useRef<HTMLHeadingElement>(null);
  const [moved, setMoved] = useState(0);
  useEffect(() => {
    if (moved > 0) ref.current?.focus();
  }, [moved]);
  return { ref, move: () => setMoved((now) => now + 1) };
}

export function Listed<T>({
  state,
  reload,
  shape,
  reserve,
  children,
}: {
  state: Loaded<T>;
  reload: () => void;
  shape: LoadingShape;
  /** A min-height class that keeps the room the loaded list will take, so what is below does not move. */
  reserve?: string;
  children: (data: T) => ReactNode;
}) {
  if (state.status === "loading")
    return (
      <LoadingStatus
        label={<Trans id="system.loading">Loading</Trans>}
        shape={shape}
        retry={reload}
        {...(reserve ? { reserve } : {})}
      />
    );
  if (state.status === "failed")
    return (
      <ErrorPanel focusOnMount error={state.error} onRetry={reload} {...shellCopy("link", state.error)} />
    );
  return <>{children(state.data)}</>;
}

export function ConfirmChange({
  title,
  label,
  children,
  isOpen,
  onClose,
  run,
  onDone,
  onDeclined,
  onFailure,
  copyFor,
  form = false,
  unavailable = false,
  locked = false,
  offlineReason,
  confirmId = "confirm-run",
  dismiss,
  danger = false,
}: {
  /** The confirm ends or refuses something. */
  danger?: boolean;
  /** The words of the button that leaves things as they are, where "Not now" does not fit. */
  dismiss?: ReactNode;
  /** The test id of the confirm button, where a screen has to tell its own apart. */
  confirmId?: string;
  title: ReactNode;
  label: ReactNode;
  children: ReactNode;
  /** The children are fields, not the words of one paragraph. */
  form?: boolean;
  /** The confirm button does nothing while what was filled in cannot be sent. */
  unavailable?: boolean;
  /** The dialog cannot be left now: its writes are under way. */
  locked?: boolean;
  /** Said under the confirm button while the browser is offline. */
  offlineReason?: string;
  isOpen: boolean;
  onClose: () => void;
  run: () => Promise<void>;
  onDone?: () => void;
  onDeclined?: (error: ApiError) => void;
  onFailure?: (error: ApiError) => void;
  copyFor?: (error: ApiError) => ShellWords | undefined;
}) {
  const action = useChange(
    async () => {
      await run();
      onClose();
      onDone?.();
    },
    (error) => {
      onFailure?.(error);
      // With no password there is nothing to try again with, so the dialog stays to say how to get one.
      if (error.code !== "step_up_required" || hasNoPassword(error)) return;
      onClose();
      onDeclined?.(error);
    },
  );
  const { reset } = action;
  useEffect(() => {
    if (!isOpen) reset();
  }, [isOpen, reset]);
  return (
    <Dialog title={title} isOpen={isOpen} locked={locked} onOpenChange={(open) => !open && onClose()}>
      <div className="flex flex-col gap-5">
        {form ? <div>{children}</div> : <p>{children}</p>}
        {action.failure ? (
          <ErrorPanel
            focusOnMount
            error={action.failure}
            {...(copyFor?.(action.failure) ?? changeCopy(action.failure))}
          />
        ) : null}
        <div className="flex flex-wrap gap-3">
          <Button
            rank={danger ? "danger" : "primary"}
            busy={action.pending}
            aria-disabled={action.pending || !action.online || unavailable}
            data-testid={confirmId}
            {...(action.online || offlineReason === undefined ? {} : { reason: offlineReason })}
            onPress={() => {
              if (!unavailable) void action.run();
            }}
          >
            {label}
          </Button>
          <Button aria-disabled={action.pending} onPress={onClose} data-testid="confirm-cancel">
            {dismiss ?? <Trans id="members.dismiss">Not now</Trans>}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

const BY_REASON: Record<string, ShellWords> = {
  last_owner: { what: <Trans id="members.last_owner.what">A workspace needs one Owner</Trans> },
  already_owner: { what: <Trans id="members.already_owner.what">That person is already the Owner</Trans> },
  use_leave: { what: <Trans id="members.use_leave.what">Use Leave workspace to remove yourself</Trans> },
};

export function changeCopy(error: ApiError): ShellWords {
  const own = BY_REASON[error.details?.reason ?? ""];
  if (own) return own;
  if (error.code === "step_up_required")
    return {
      what: <Trans id="members.not_confirmed.what">Your password was not confirmed</Trans>,
      meaning: (
        <Trans id="members.not_confirmed.meaning">
          Nothing was changed. Do it again and enter your password or sign-in code.
        </Trans>
      ),
    };
  if (error.state === "forbidden")
    return { what: <Trans id="members.forbidden.what">You cannot make that change</Trans> };
  return shellCopy("link", error);
}
