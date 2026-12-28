import { Trans, useLingui } from "@lingui/react/macro";
import { type ReactNode, useState } from "react";
import { Form } from "react-aria-components";
import { useActions } from "../../auth/auth-frame";
import { type ApiError, outcomeUnknown } from "../../http/client";
import { Button } from "../../ui/button";
import { Dialog } from "../../ui/dialog";
import { ErrorPanel } from "../../ui/error-panel";
import { TextField } from "../../ui/text-field";
import { UNCONFIRMED } from "../../ui/unconfirmed";
import { type Identity, usePortal } from "./portal-shell";

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const MAX_NAME = 200;
const MAX_EMAIL = 320;

/** Why a hold was refused, when no channel could be held. */
function holdRefusal(reason: unknown): { what: ReactNode; meaning: ReactNode } | null {
  if (reason === "already_being_sent")
    return {
      what: <Trans id="portal.refused.being_sent.what">This post is already being sent</Trans>,
      meaning: (
        <Trans id="portal.refused.being_sent.meaning">
          It can no longer be held. Contact your agency. Your note was not saved.
        </Trans>
      ),
    };
  if (reason === "already_on_hold")
    return {
      what: <Trans id="portal.refused.on_hold.what">This post is already on hold</Trans>,
      meaning: (
        <Trans id="portal.refused.on_hold.meaning">Nothing was changed. Your note was not saved.</Trans>
      ),
    };
  if (reason === "hold_not_possible")
    return {
      what: <Trans id="portal.refused.not_waiting.what">This post is not waiting to be sent</Trans>,
      meaning: (
        <Trans id="portal.refused.not_waiting.meaning">
          There is nothing to hold. Your note was not saved.
        </Trans>
      ),
    };
  return null;
}

// The member who copied this link worked on the post, so their link may not approve it.
const OwnPostWhat = () => (
  <Trans id="portal.own_post.what">You cannot decide this post with this link.</Trans>
);
const OwnPostMeaning = () => (
  <Trans id="portal.own_post.meaning">
    The person who made this link worked on this post and needs someone else to approve it. Ask another person
    in the team for a link.
  </Trans>
);

/** The same words where the decide buttons would stand. */
export const OwnPost = () => (
  <>
    <OwnPostWhat /> <OwnPostMeaning />
  </>
);

/** Why a decision, an undo or a hold was refused, in the words of a client; the answer of the server decides, never the page. */
export function refusalCopy(error: ApiError): { what: ReactNode; meaning: ReactNode } {
  const reason = error.details?.reason;
  if (error.code === "too_many_requests")
    return {
      what: <Trans id="portal.refused.limit.what">Too many tries</Trans>,
      meaning: (
        <Trans id="portal.refused.limit.meaning">Wait a while, then try again. Nothing was changed.</Trans>
      ),
    };
  if (reason === "comment_cap")
    return {
      what: <Trans id="portal.refused.comment_cap.what">This post has the most comments it can hold</Trans>,
      meaning: (
        <Trans id="portal.refused.comment_cap.meaning">
          Contact your agency to continue the conversation. Your comment was not sent.
        </Trans>
      ),
    };
  const hold = holdRefusal(reason);
  if (hold) return hold;
  if (reason === "self_approval_forbidden") return { what: <OwnPostWhat />, meaning: <OwnPostMeaning /> };
  if (reason === "undo_window_closed" || reason === "grant_consumed")
    return {
      what: <Trans id="portal.refused.undo_closed.what">Your approval can no longer be taken back</Trans>,
      meaning: (
        <Trans id="portal.refused.undo_closed.meaning">
          The 10 minutes passed, or the post is already being published. Nothing was changed.
        </Trans>
      ),
    };
  if (reason === "already_decided" || reason === "request_not_open")
    return {
      what: <Trans id="portal.refused.decided.what">This post was already decided</Trans>,
      meaning: (
        <Trans id="portal.refused.decided.meaning">
          Reload the page to see the decision. Nothing was changed.
        </Trans>
      ),
    };
  if (reason === "stale")
    return {
      what: <Trans id="portal.refused.stale.what">This post changed after it was sent</Trans>,
      meaning: (
        <Trans id="portal.refused.stale.meaning">
          Open the new review from your list. Nothing was recorded.
        </Trans>
      ),
    };
  if (error.state === "session_expired")
    return {
      what: <Trans id="portal.refused.ended.what">This link is no longer active</Trans>,
      meaning: <Trans id="portal.refused.ended.meaning">Nothing was recorded. Ask for a new link.</Trans>,
    };
  if (outcomeUnknown(error)) return UNCONFIRMED;
  return {
    what: <Trans id="portal.refused.other.what">We could not save that</Trans>,
    meaning: <Trans id="portal.refused.other.meaning">Try again. Nothing was recorded.</Trans>,
  };
}

interface Props {
  title: ReactNode;
  confirm: ReactNode;
  onClose: () => void;
  onConfirm: (who: Identity) => Promise<void>;
}

function EmailField({
  value,
  invalid,
  onChange,
}: {
  value: string;
  invalid: boolean;
  onChange: (value: string) => void;
}) {
  const { t } = useLingui();
  return (
    <TextField
      label={t({ id: "portal.identity.email", message: "Your email" })}
      testId="identity-email"
      name="email"
      type="email"
      maxLength={MAX_EMAIL}
      value={value}
      onChange={onChange}
      {...(invalid
        ? { errorMessage: t({ id: "portal.identity.email_bad", message: "Enter a valid email address." }) }
        : {})}
    />
  );
}

// Its fields start from what the client typed before, each time the dialog opens.
function IdentityForm({
  confirm,
  onClose,
  onConfirm,
  actions,
}: Omit<Props, "title"> & { actions: ReturnType<typeof useActions> }) {
  const { t } = useLingui();
  const { identity, setIdentity } = usePortal();
  const [name, setName] = useState(identity.name);
  const [email, setEmail] = useState(identity.email);
  const [invalid, setInvalid] = useState({ name: false, email: false });
  const submit = () => {
    const bad = { name: name.trim() === "", email: !EMAIL.test(email.trim()) };
    setInvalid(bad);
    if (bad.name || bad.email) return;
    const who = { name: name.trim(), email: email.trim() };
    void actions.run("decide", async () => {
      await onConfirm(who);
      setIdentity(who);
      onClose();
    });
  };
  return (
    <Form
      validationBehavior="aria"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
      className="flex flex-col gap-5"
    >
      <p>
        <Trans id="portal.identity.note">
          Nobody checks this. We keep it with your decision as what you told us.
        </Trans>
      </p>
      <TextField
        label={t({ id: "portal.identity.name", message: "Your name" })}
        testId="identity-name"
        name="name"
        maxLength={MAX_NAME}
        value={name}
        onChange={(next) => {
          setName(next);
          setInvalid((now) => ({ ...now, name: false }));
        }}
        {...(invalid.name
          ? { errorMessage: t({ id: "portal.identity.name_bad", message: "Enter your name." }) }
          : {})}
      />
      <EmailField
        value={email}
        invalid={invalid.email}
        onChange={(next) => {
          setEmail(next);
          setInvalid((now) => ({ ...now, email: false }));
        }}
      />
      {actions.failure ? (
        <ErrorPanel focusOnMount error={actions.failure} {...refusalCopy(actions.failure)} />
      ) : null}
      <div className="flex flex-wrap gap-3">
        <Button
          type="submit"
          busy={actions.busy !== null}
          aria-disabled={actions.busy !== null || !actions.online}
          data-testid="identity-confirm"
        >
          {confirm}
        </Button>
        <Button onPress={onClose} aria-disabled={actions.busy !== null} className="bg-surface text-text">
          <Trans id="portal.identity.cancel">Cancel</Trans>
        </Button>
      </div>
    </Form>
  );
}

/**
 * Asks who is deciding before a decision is sent. Nobody checks the answer: it is kept with the decision as what the
 * holder of the link said. The dialog stays open and busy until the server answers.
 */
export function IdentityDialog({ open, title, ...rest }: Props & { open: boolean }) {
  const actions = useActions();
  return (
    <Dialog
      title={title}
      isOpen={open}
      onOpenChange={(next) => !next && rest.onClose()}
      locked={actions.busy !== null}
    >
      <IdentityForm {...rest} actions={actions} />
    </Dialog>
  );
}
