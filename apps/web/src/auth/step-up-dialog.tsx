import { Trans, useLingui } from "@lingui/react/macro";
import { Form } from "react-aria-components";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { ErrorPanel } from "../ui/error-panel";
import { TextField } from "../ui/text-field";
import { shellCopy } from "./auth-copy";
import { SubmitButton, type useAction } from "./auth-frame";

export type Method = "password" | "totp";

const StepUpTitle = ({ method }: { method: Method }) =>
  method === "totp" ? (
    <Trans id="auth.step_up.title_code">Enter your authentication code</Trans>
  ) : (
    <Trans id="auth.step_up.title">Confirm your password</Trans>
  );

type Proof = "password" | "code" | "recovery";
const proofOf = (method: Method, recovery: boolean): Proof =>
  method === "password" ? "password" : recovery ? "recovery" : "code";

function StepUpIntro({ proof }: { proof: Proof }) {
  if (proof === "password") {
    return <Trans id="auth.step_up.intro">This action needs your password again.</Trans>;
  }
  if (proof === "recovery") {
    return (
      <Trans id="auth.step_up.intro_recovery">
        This action needs one of your recovery codes. Each code works once.
      </Trans>
    );
  }
  return <Trans id="auth.step_up.intro_code">This action needs a code from your authenticator app.</Trans>;
}

function StepUpField({
  proof,
  value,
  onValue,
}: {
  proof: Proof;
  value: string;
  onValue: (value: string) => void;
}) {
  const { t } = useLingui();
  const fields = {
    password: {
      label: t({ id: "auth.step_up.password", message: "Password" }),
      name: "password",
      testId: "stepup-password",
      type: "password" as const,
      autoComplete: "current-password",
    },
    code: {
      label: t({ id: "auth.mfa.code_label", message: "Authentication code" }),
      name: "code",
      testId: "stepup-code",
      placeholder: t({ id: "auth.ph.code", message: "123456" }),
      autoComplete: "one-time-code",
      inputMode: "numeric" as const,
      maxLength: 6,
    },
    recovery: {
      label: t({ id: "auth.mfa.recovery_label", message: "Recovery code" }),
      name: "code",
      testId: "stepup-code",
      placeholder: t({ id: "auth.ph.recovery", message: "abc12-def34" }),
      autoComplete: "one-time-code",
      inputMode: "text" as const,
    },
  };
  return <TextField {...fields[proof]} isRequired value={value} onChange={onValue} />;
}

interface FormProps {
  method: Method;
  recovery: boolean;
  value: string;
  onValue: (value: string) => void;
  onToggleRecovery: () => void;
  check: ReturnType<typeof useAction>;
  onCancel: () => void;
}

function StepUpForm({ method, recovery, value, onValue, onToggleRecovery, check, onCancel }: FormProps) {
  const failure = check.failure;
  const code = method === "totp";
  const proof = proofOf(method, recovery);
  return (
    <Form
      onSubmit={(event) => {
        event.preventDefault();
        void check.run();
      }}
      className="flex flex-col gap-5"
    >
      <p>
        <StepUpIntro proof={proof} />
      </p>
      <StepUpField proof={proof} value={value} onValue={onValue} />
      {code ? (
        <div>
          <Button aria-disabled={check.pending} onPress={onToggleRecovery}>
            {recovery ? (
              <Trans id="auth.mfa.use_code">Use an authenticator code</Trans>
            ) : (
              <Trans id="auth.mfa.use_recovery">Use a recovery code</Trans>
            )}
          </Button>
        </div>
      ) : null}
      {failure ? (
        <ErrorPanel focusOnMount error={failure} {...shellCopy(code ? "step-up-code" : "step-up", failure)} />
      ) : null}
      <div className="flex flex-wrap gap-3">
        <SubmitButton testId="stepup-submit" pending={check.pending} online={check.online}>
          <Trans id="auth.step_up.confirm">Confirm</Trans>
        </SubmitButton>
        {/* While the check runs, cancel and dismiss are unavailable: the answer would arrive at a closed dialog. */}
        <Button aria-disabled={check.pending} onPress={onCancel}>
          <Trans id="auth.step_up.cancel">Cancel</Trans>
        </Button>
      </div>
    </Form>
  );
}

// Its own file, so a page that never asks for a step-up does not download the dialog.
export function StepUpDialog({ open, form }: { open: boolean; form: FormProps }) {
  return (
    <Dialog
      title={<StepUpTitle method={form.method} />}
      isOpen={open}
      onOpenChange={(next) => !next && !form.check.pending && form.onCancel()}
    >
      <StepUpForm {...form} />
    </Dialog>
  );
}
