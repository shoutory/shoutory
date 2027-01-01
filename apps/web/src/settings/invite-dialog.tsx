import { Trans } from "@lingui/react/macro";
import { type ReactNode, useState } from "react";
import { Button } from "../ui/button";
import { useChange } from "../ui/change-actions";
import { Dialog } from "../ui/dialog";
import { isMailNotSetUp } from "../ui/mail-not-set-up";
import { LinkOnce } from "./link-once";

interface ShownLink {
  email: string;
  /** What the person is invited to. */
  name: string;
  link: string;
  confirms: boolean;
}

export interface InviteDoors {
  onSent: () => void;
  onShown: (made: ShownLink) => void;
  onPending: (pending: boolean) => void;
}

/** Sending an invitation. A server that turns out to send no mail is no failure: the form turns to the link. */
export function useInvite(send: () => Promise<void>, refuseMail: () => void) {
  const action = useChange(send, (error) => {
    if (isMailNotSetUp(error)) refuseMail();
  });
  const { failure } = action;
  return { ...action, failure: failure && !isMailNotSetUp(failure) ? failure : null };
}

/**
 * The Invite button and its dialog. While a request is on its way, or a link shows, neither Escape nor a click outside
 * closes it: the link is shown only here.
 */
export function InviteDialog({
  openTestId,
  title,
  onSent,
  form,
}: {
  openTestId: string;
  title: ReactNode;
  onSent: () => void;
  form: (doors: InviteDoors) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [shown, setShown] = useState<ShownLink | null>(null);
  const close = () => {
    setOpen(false);
    setPending(false);
    setShown(null);
  };
  const doors: InviteDoors = {
    onPending: setPending,
    onSent: () => {
      close();
      onSent();
    },
    onShown: (made) => {
      setShown(made);
      onSent();
    },
  };
  return (
    <>
      <Button rank="primary" onPress={() => setOpen(true)} data-testid={openTestId}>
        <Trans id="invite.open">Invite</Trans>
      </Button>
      <Dialog
        title={shown ? <Trans id="invite.link.title">Invitation link</Trans> : title}
        isOpen={open}
        locked={pending || shown !== null}
        onOpenChange={(next) => (next ? setOpen(true) : close())}
      >
        {shown ? <LinkOnce {...shown} onDone={close} /> : form(doors)}
      </Dialog>
    </>
  );
}
