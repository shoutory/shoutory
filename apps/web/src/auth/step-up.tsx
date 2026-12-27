import { createContext, lazy, type ReactNode, Suspense, useContext, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { z } from "zod";
import { ApiError, request } from "../http/client";
import { cleanCode } from "../i18n/i18n";
import { signInPath } from "../session/return-to";
import { isChunkFailure } from "../stale-chunk";
import { hasNoPassword } from "../ui/no-password";
import { useAction } from "./auth-frame";
import type { Method } from "./step-up-dialog";

type StepUp = <T>(call: () => Promise<T>) => Promise<T>;
const StepUpContext = createContext<StepUp | null>(null);

// The dialog is fetched when the first step-up is asked for: most visits never ask.
const loadDialog = () => import("./step-up-dialog");
const StepUpDialog = lazy(async () => ({ default: (await loadDialog()).StepUpDialog }));

// The code is fetched before the dialog is asked to show, so a failed download ends the call as a refused step-up in the
// caller's own failed state; left to the render it would reach the error page in the middle of the action.
async function dialogLoads(): Promise<boolean> {
  try {
    await loadDialog();
    return true;
  } catch (error) {
    if (isChunkFailure(error)) return false;
    throw error;
  }
}

export function useStepUp(): StepUp {
  const stepUp = useContext(StepUpContext);
  if (!stepUp) throw new Error("useStepUp is used outside the StepUpProvider");
  return stepUp;
}

const verified = z.object({ status: z.boolean() });
const verifyPassword = (password: string) =>
  request(verified, "/api/auth/verify-password", { method: "POST", body: { password }, envelope: false });
// With a live session this route only records a new step-up; the answer carries the user.
const codeVerified = z.object({ user: z.object({ email: z.string() }) });
const verifyCode = (code: string, recovery: boolean) =>
  request(codeVerified, `/api/auth/two-factor/${recovery ? "verify-backup-code" : "verify-totp"}`, {
    method: "POST",
    body: { code: cleanCode(code) },
    envelope: false,
  });

// A second refusal, a cancel and a failed check return the original refusal. Anything but a code means the password.
// With no password to type there is nothing to ask, so the refusal goes to the caller as it is.
async function replayOnce<T>(
  call: () => Promise<T>,
  confirm: (method: Method) => Promise<boolean>,
): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== "step_up_required" || hasNoPassword(error))
      throw error;
    const method = error.details?.method === "totp" ? "totp" : "password";
    if (!(await dialogLoads()) || !(await confirm(method))) throw error;
    return call();
  }
}

// A 401 `unauthenticated` while checking means the session is over: sign-in, which brings the person back afterwards.
// Every end of the dialog empties it, so no password, code or old error stays for the next time it opens.
export function StepUpProvider({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const location = useLocation();
  // "never" keeps the dialog's code unfetched until the first step-up is asked for.
  const [shown, setShown] = useState<"never" | "open" | "closed">("never");
  const [method, setMethod] = useState<Method>("password");
  const [recovery, setRecovery] = useState(false);
  const [value, setValue] = useState("");
  const asking = useRef<Promise<boolean> | null>(null);
  const answer = useRef<(confirmed: boolean) => void>(() => undefined);
  function clear(next: boolean) {
    setValue("");
    setRecovery(next);
    check.reset();
  }
  function finish(confirmed: boolean) {
    clear(false);
    setShown("closed");
    asking.current = null;
    answer.current(confirmed);
  }
  const confirm = (wanted: Method) => {
    asking.current ??= new Promise<boolean>((resolve) => {
      answer.current = resolve;
      setMethod(wanted);
      setShown("open");
    });
    return asking.current;
  };
  const check = useAction(
    async () => {
      await (method === "totp" ? verifyCode(value, recovery) : verifyPassword(value));
      finish(true);
    },
    (error) => {
      setValue("");
      if (error.state !== "session_expired") return;
      finish(false);
      void navigate(signInPath(location.pathname + location.search));
    },
  );
  const stepUp: StepUp = (call) => replayOnce(call, confirm);
  return (
    <StepUpContext.Provider value={stepUp}>
      {children}
      {shown !== "never" ? (
        <Suspense fallback={null}>
          <StepUpDialog
            open={shown === "open"}
            form={{
              method,
              recovery,
              value,
              onValue: setValue,
              onToggleRecovery: () => clear(!recovery),
              check,
              onCancel: () => finish(false),
            }}
          />
        </Suspense>
      ) : null}
    </StepUpContext.Provider>
  );
}
