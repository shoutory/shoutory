import { Trans, useLingui } from "@lingui/react/macro";
import { type ReactNode, useEffect, useState } from "react";
import { Form } from "react-aria-components";
import type { ShellWords } from "../auth/auth-copy";
import type { ApiError } from "../http/client";
import { Button } from "../ui/button";
import { changeCopy, useChange } from "../ui/change-actions";
import { Dialog } from "../ui/dialog";
import { ErrorPanel } from "../ui/error-panel";
import { TextField } from "../ui/text-field";

/** The words of the field where what is typed is not a name. */
interface FieldWords {
  label: string;
  expected: ReactNode;
  need: string;
}

function useNameWords(expected: string): FieldWords {
  const { t } = useLingui();
  return {
    label: t({ id: "typed_confirm.label", message: "Type the name to confirm" }),
    expected: (
      <Trans id="typed_confirm.expected">
        The name is <bdi dir="auto">{expected}</bdi>.
      </Trans>
    ),
    need: t({ id: "typed_confirm.need_name", message: "Type the name exactly to continue." }),
  };
}

/**
 * Asks for a name to be typed before something that is hard to undo. It is an alert dialog: it names what ends and what
 * stays, the button keeps its place while the call runs, and the call is sent only when the typed text is the name.
 */
export function TypedConfirm({
  title,
  expected,
  label,
  isOpen,
  onClose,
  run,
  field,
  copyFor,
  children,
}: {
  title: ReactNode;
  expected: string;
  label: ReactNode;
  isOpen: boolean;
  onClose: () => void;
  run: (typed: string) => Promise<void>;
  field?: FieldWords;
  copyFor?: (error: ApiError) => ShellWords | undefined;
  children: ReactNode;
}) {
  const nameWords = useNameWords(expected);
  const words = field ?? nameWords;
  const [typed, setTyped] = useState("");
  const action = useChange(async () => {
    await run(typed.trim());
    onClose();
  });
  const { reset } = action;
  useEffect(() => {
    if (!isOpen) {
      setTyped("");
      reset();
    }
  }, [isOpen, reset]);
  const matches = typed.trim() === expected;
  const submit = () => {
    if (matches && !action.pending) void action.run();
  };
  return (
    <Dialog
      role="alertdialog"
      locked={action.pending}
      title={title}
      isOpen={isOpen}
      onOpenChange={(open) => !open && onClose()}
    >
      <Form
        className="flex flex-col gap-5"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <div className="flex flex-col gap-3">{children}</div>
        <TextField
          label={words.label}
          testId="typed-confirm-input"
          value={typed}
          onChange={setTyped}
          autoComplete="off"
          // The dialog asks for this one thing, so the focus starts here, not on the dialog.
          autoFocus
          isRequired
        />
        <p className="text-sm text-text-muted">{words.expected}</p>
        {action.failure ? (
          <ErrorPanel
            focusOnMount
            error={action.failure}
            {...(copyFor?.(action.failure) ?? changeCopy(action.failure))}
          />
        ) : null}
        <div className="flex flex-wrap gap-3">
          <Button
            type="submit"
            rank="danger"
            data-testid="typed-confirm-submit"
            busy={action.pending}
            aria-disabled={!matches || action.pending || !action.online}
            {...(matches ? {} : { reason: words.need })}
          >
            {label}
          </Button>
          <Button aria-disabled={action.pending} onPress={onClose} data-testid="confirm-cancel">
            <Trans id="members.dismiss">Not now</Trans>
          </Button>
        </div>
      </Form>
    </Dialog>
  );
}
