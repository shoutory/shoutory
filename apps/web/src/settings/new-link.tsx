import { Trans } from "@lingui/react/macro";
import { type ReactNode, useState } from "react";
import { useInstanceMode } from "../auth/instance-mode";
import type { ApiError } from "../http/client";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { DirText } from "../ui/dir-text";
import { ErrorPanel } from "../ui/error-panel";
import { LinkOnce } from "./link-once";
import { changeCopy, useChange } from "./member-actions";

type Words = { what: ReactNode; meaning: ReactNode };

/** A new link for a pending invitation: it asks first, because the old one stops, then shows the new one once. */
export function NewLink({
  email,
  name,
  run,
  onClose,
  copyFor,
}: {
  /** Whose invitation is to get a new link; null while none is asked for. */
  email: string | null;
  /** What the person is invited to. */
  name: string;
  run: () => Promise<string>;
  onClose: () => void;
  copyFor?: (error: ApiError) => Words | undefined;
}) {
  const mode = useInstanceMode();
  const [link, setLink] = useState<string | null>(null);
  const action = useChange(async () => setLink(await run()));
  const close = () => {
    setLink(null);
    action.reset();
    onClose();
  };
  const address = email ?? "";
  return (
    <Dialog
      title={
        <Trans id="invite.new_link.title">
          New link for <DirText dir="ltr">{address}</DirText>
        </Trans>
      }
      isOpen={email !== null}
      onOpenChange={(open) => !open && close()}
      locked={action.pending || link !== null}
    >
      {link === null ? (
        <div className="flex flex-col gap-5">
          <p>
            <Trans id="invite.new_link.body">The link they have now stops working.</Trans>
          </p>
          {action.failure ? (
            <ErrorPanel
              focusOnMount
              error={action.failure}
              {...(copyFor?.(action.failure) ?? changeCopy(action.failure))}
            />
          ) : null}
          <div className="flex flex-wrap gap-3">
            <Button
              busy={action.pending}
              aria-disabled={action.pending || !action.online}
              onPress={() => void action.run()}
            >
              <Trans id="invitations.new_link">New link</Trans>
            </Button>
            <Button aria-disabled={action.pending} onPress={close}>
              <Trans id="members.dismiss">Not now</Trans>
            </Button>
          </div>
        </div>
      ) : (
        <LinkOnce email={address} name={name} link={link} confirms={mode.known && mode.mail} onDone={close} />
      )}
    </Dialog>
  );
}
