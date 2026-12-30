import { Trans, useLingui } from "@lingui/react/macro";
import { headerKey } from "@shoutory/core/crypto/header-key";
import { type FormEvent, useState } from "react";
import { Form } from "react-aria-components";
import { z } from "zod";
import { useStepUp } from "../../../auth/step-up";
import { type ApiError, outcomeUnknown, request } from "../../../http/client";
import { Button } from "../../../ui/button";
import { changeCopy, useChange } from "../../../ui/change-actions";
import { Dialog } from "../../../ui/dialog";
import { isolate } from "../../../ui/dir-text";
import { ErrorPanel } from "../../../ui/error-panel";
import { Select } from "../../../ui/select";
import { TextField } from "../../../ui/text-field";
import { UNCONFIRMED } from "../../../ui/unconfirmed";
import { testCopy, useKeyTest, useVerdictWords } from "./key-test";
import { createdSchema, type KeyRow, type ProviderChoice } from "./keys-data";
import { useOfflineLine } from "./offline-line";
import { TermsLink } from "./terms-link";

const MAX_LABEL = 64;

/** Adding a key names it and picks who it is for; replacing one takes only the new key. */
export type KeyTarget =
  | { readonly mode: "add"; readonly choices: readonly ProviderChoice[] }
  | { readonly mode: "replace"; readonly row: KeyRow; readonly choice: ProviderChoice };

interface Props {
  base: string;
  target: KeyTarget;
  onClose: () => void;
  onSaved: (keyId: string, tested: boolean) => void;
  /** A save was refused, or its answer was lost. */
  onFailure: () => void;
}

const saveCopy = (error: ApiError) => (outcomeUnknown(error) ? UNCONFIRMED : changeCopy(error));

const whose = (choice: ProviderChoice) => ({
  provider: choice.provider,
  ...(choice.server_id === undefined ? {} : { server_id: choice.server_id }),
});

interface Typed {
  readonly choice: ProviderChoice | undefined;
  readonly label: string;
  readonly key: string;
  readonly tested: boolean;
}

function useSaveKey({ base, target, onClose, onSaved, onFailure }: Props, typed: Typed) {
  const stepUp = useStepUp();
  return useChange(async () => {
    const { choice, key, tested } = typed;
    if (target.mode === "replace") {
      const at = `${base}/${target.row.id}`;
      await stepUp(() => request(z.unknown(), at, { method: "PUT", body: { key }, envelope: false }));
      onSaved(target.row.id, tested);
    } else if (choice) {
      const body = { ...whose(choice), label: typed.label.trim(), key };
      const made = await stepUp(() => request(createdSchema, base, { method: "POST", body }));
      onSaved(made.id, tested);
    }
    onClose();
  }, onFailure);
}

// The typed key lives in this form only, which is unmounted as soon as it is saved or left.
function useKeyForm(props: Props) {
  const { base, target } = props;
  const test = useKeyTest(base);
  const [picked, setPicked] = useState(target.mode === "add" ? (target.choices[0]?.value ?? "") : "");
  const [label, setLabel] = useState("");
  const [key, setKey] = useState("");
  const [badShape, setBadShape] = useState(false);
  const choice =
    target.mode === "replace" ? target.choice : target.choices.find((one) => one.value === picked);
  const save = useSaveKey(props, { choice, label, key, tested: test.verdict === "ok" });
  const missing = choice === undefined || key === "" || (target.mode === "add" && label.trim() === "");
  const sendable = () => {
    const bad = !headerKey.safeParse(key).success;
    setBadShape(bad);
    return !bad;
  };
  // A verdict is about the key and provider it was asked for, and no other.
  const changed = (set: (next: string) => void) => (next: string) => {
    set(next);
    setBadShape(false);
    test.clear();
  };
  const runTest = () => {
    if (choice && key !== "" && sendable()) void test.run({ ...whose(choice), key });
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!missing && !save.pending && save.online && sendable()) void save.run();
  };
  const setters = { setLabel, setKey: changed(setKey), pick: changed(setPicked) };
  return { choice, label, key, badShape, missing, test, save, runTest, submit, ...setters };
}

type KeyForm = ReturnType<typeof useKeyForm>;

function Fields({ form, target }: { form: KeyForm; target: KeyTarget }) {
  const { t } = useLingui();
  const name = isolate(form.choice?.name ?? "");
  return (
    <>
      {target.mode === "add" ? (
        <>
          <Select
            label={t({ id: "ai.keys.provider", message: "Provider" })}
            testId="ai-key-provider"
            value={form.choice?.value ?? ""}
            onChange={form.pick}
            options={target.choices.map((one) => ({ value: one.value, label: one.name }))}
          />
          <TextField
            label={t({ id: "ai.keys.label", message: "Label" })}
            testId="ai-key-label"
            maxLength={MAX_LABEL}
            isRequired
            value={form.label}
            onChange={form.setLabel}
          />
        </>
      ) : null}
      <TextField
        label={t({ id: "ai.keys.key", message: "Key" })}
        testId="ai-key-secret"
        type="password"
        autoComplete="new-password"
        isRequired
        value={form.key}
        onChange={form.setKey}
        description={t({
          id: "ai.keys.key_help",
          message: `After you save, we show only the last 4 characters. ${name} terms apply to what you send.`,
        })}
        {...(form.badShape
          ? {
              errorMessage: t({
                id: "ai.keys.bad_shape",
                message: "This key has a character that cannot be sent. Copy it again.",
              }),
            }
          : {})}
      />
      {form.choice ? <TermsLink choice={form.choice} /> : null}
    </>
  );
}

function TestLine({ form }: { form: KeyForm }) {
  const words = useVerdictWords(form.choice?.name ?? "");
  const { test } = form;
  return (
    <div role="status" aria-live="polite" className="flex flex-col gap-3">
      {test.busy ? (
        <p>
          <Trans id="ai.keys.testing">Testing the key…</Trans>
        </p>
      ) : null}
      {test.verdict === null ? null : <p data-testid="ai-key-verdict">{words[test.verdict]}</p>}
      {test.failure === null ? null : <ErrorPanel error={test.failure} {...testCopy(test.failure)} />}
    </div>
  );
}

function Actions({ form, onClose }: { form: KeyForm; onClose: () => void }) {
  const { online, describes, line } = useOfflineLine();
  return (
    <>
      {line}
      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="submit"
          data-testid="ai-key-save"
          busy={form.save.pending}
          aria-disabled={form.save.pending || !online || form.missing}
          {...describes}
        >
          <Trans id="ai.keys.save">Save key</Trans>
        </Button>
        <Button
          data-testid="ai-key-dialog-test"
          busy={form.test.busy}
          aria-disabled={form.test.busy || !online || form.key === ""}
          {...describes}
          onPress={form.runTest}
        >
          <Trans id="ai.keys.test">Test key</Trans>
        </Button>
        <Button aria-disabled={form.save.pending} onPress={onClose}>
          <Trans id="members.dismiss">Not now</Trans>
        </Button>
      </div>
    </>
  );
}

export function KeyDialog(props: Props) {
  const form = useKeyForm(props);
  return (
    <Dialog
      title={
        props.target.mode === "add" ? (
          <Trans id="ai.keys.add">Add key</Trans>
        ) : (
          <Trans id="ai.keys.replace">Replace key</Trans>
        )
      }
      isOpen
      locked={form.save.pending}
      onOpenChange={(open) => !open && props.onClose()}
    >
      <Form onSubmit={form.submit} validationBehavior="aria" className="flex flex-col gap-4">
        <Fields form={form} target={props.target} />
        {form.save.failure ? (
          <ErrorPanel focusOnMount error={form.save.failure} {...saveCopy(form.save.failure)} />
        ) : null}
        <Actions form={form} onClose={props.onClose} />
        <TestLine form={form} />
      </Form>
    </Dialog>
  );
}
