import { Trans, useLingui } from "@lingui/react/macro";
import { portalHoldAnswer } from "@shoutory/core/portal/view-model";
import { useEffect, useRef, useState } from "react";
import { Form } from "react-aria-components";
import type { z } from "zod";
import { useActions } from "../../auth/auth-frame";
import { request } from "../../http/client";
import { Banner } from "../../ui/banner";
import { Button } from "../../ui/button";
import { Dialog } from "../../ui/dialog";
import { DirText, isolate } from "../../ui/dir-text";
import { ErrorPanel } from "../../ui/error-panel";
import { TextArea } from "../../ui/text-area";
import { type RequestView, requestPath, type Variant } from "./portal-data";
import { refusalCopy } from "./portal-decide";
import { usePortal } from "./portal-shell";

// The client's way to stop a post they approved before it goes out. Only the agency can let it go again.
const MAX_NOTE = 2000;

export type HoldAnswers = z.infer<typeof portalHoldAnswer>["channels"];

export function SendState({ send }: { send: Exclude<Variant["send"], null | "waiting"> }) {
  if (send === "on_hold") return <Trans id="portal.send.on_hold">On hold</Trans>;
  if (send === "being_sent") return <Trans id="portal.send.being_sent">Already being sent</Trans>;
  return <Trans id="portal.send.not_waiting">Not waiting to be sent</Trans>;
}

function AnswerWord({ answer }: { answer: HoldAnswers[number]["answer"] }) {
  if (answer === "held") return <Trans id="portal.send.on_hold">On hold</Trans>;
  if (answer === "already_on_hold") return <Trans id="portal.hold.already">Already on hold</Trans>;
  if (answer === "already_being_sent") return <SendState send="being_sent" />;
  return <SendState send="not_waiting" />;
}

export function HoldResult({ answers, variants }: { answers: HoldAnswers; variants: Variant[] }) {
  const { shell } = usePortal();
  const agency = isolate(shell.workspace_name);
  const said = useRef<HTMLDivElement>(null);
  // The button that asked is gone once the post is held, so the focus goes to what was answered.
  useEffect(() => said.current?.focus(), []);
  return (
    <div ref={said} tabIndex={-1} data-testid="portal-hold-answer" role="status">
      <Banner tone="info">
        <ul>
          {answers.map((one) => (
            <li key={one.ref}>
              <DirText>{variants.find((v) => v.ref === one.ref)?.channel.display_name ?? ""}</DirText>
              {": "}
              <AnswerWord answer={one.answer} />
            </li>
          ))}
        </ul>
        <p>
          <Trans id="portal.hold.told">{agency} has been told. Only they can lift the hold.</Trans>
        </p>
      </Banner>
    </div>
  );
}

interface FormProps {
  requestId: string;
  onClose: () => void;
  onHeld: (answers: HoldAnswers) => void;
  actions: ReturnType<typeof useActions>;
}

function HoldForm({ requestId, onClose, onHeld, actions }: FormProps) {
  const { t } = useLingui();
  const { shell } = usePortal();
  const agency = isolate(shell.workspace_name);
  const [note, setNote] = useState("");
  const [missing, setMissing] = useState(false);
  const submit = () => {
    const text = note.trim();
    setMissing(text === "");
    if (text === "") return;
    void actions.run("hold", async () => {
      const answer = await request(portalHoldAnswer, `${requestPath(requestId)}/hold`, {
        method: "POST",
        body: { note: text },
      });
      onHeld(answer.channels);
    });
  };
  return (
    <Form
      validationBehavior="aria"
      className="flex flex-col gap-5"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <p>
        <Trans id="portal.hold.explain">
          Channels that have not started will wait. Only {agency} can lift the hold. If this post repeats,
          only this date is held.
        </Trans>
      </p>
      <TextArea
        label={t({ id: "portal.hold.note", message: "Why should it wait?" })}
        testId="portal-hold-note"
        value={note}
        onChange={(next) => {
          setNote(next);
          setMissing(false);
        }}
        maxLength={MAX_NOTE}
        rows={4}
        {...(missing
          ? {
              errorMessage: t({
                id: "portal.hold.note_missing",
                message: "Write why this post should wait.",
              }),
            }
          : {})}
      />
      {actions.failure ? (
        <ErrorPanel focusOnMount error={actions.failure} {...refusalCopy(actions.failure)} />
      ) : null}
      <div className="flex flex-wrap gap-3">
        <Button
          type="submit"
          data-testid="portal-hold-confirm"
          busy={actions.busy !== null}
          aria-disabled={actions.busy !== null || !actions.online}
          {...(actions.online
            ? {}
            : { reason: t({ id: "auth.offline", message: "You are offline. This needs the server." }) })}
        >
          <Trans id="portal.hold.confirm">Put on hold</Trans>
        </Button>
        <Button onPress={onClose} aria-disabled={actions.busy !== null} className="bg-surface text-text">
          <Trans id="portal.identity.cancel">Cancel</Trans>
        </Button>
      </div>
    </Form>
  );
}

/** The button and its dialog. A refusal stays in the dialog; closing it reads the post again. */
export function Hold({
  view,
  onHeld,
  onClosed,
}: {
  view: RequestView;
  onHeld: (answers: HoldAnswers) => void;
  onClosed: () => void;
}) {
  const actions = useActions();
  const [open, setOpen] = useState(false);
  const close = () => {
    setOpen(false);
    if (actions.failure) onClosed();
  };
  return (
    <div>
      <Button data-testid="portal-hold" className="bg-surface text-text" onPress={() => setOpen(true)}>
        <Trans id="portal.hold.start">Hold this post</Trans>
      </Button>
      <Dialog
        title={<Trans id="portal.hold.start">Hold this post</Trans>}
        isOpen={open}
        onOpenChange={(next) => !next && close()}
        locked={actions.busy !== null}
      >
        <HoldForm
          requestId={view.request_id}
          actions={actions}
          onClose={close}
          onHeld={(answers) => {
            setOpen(false);
            onHeld(answers);
          }}
        />
      </Dialog>
    </div>
  );
}
