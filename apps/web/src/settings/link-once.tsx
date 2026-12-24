import { Trans, useLingui } from "@lingui/react/macro";
import { Button } from "../ui/button";
import { DirText } from "../ui/dir-text";
import { SendLink } from "../ui/send-link";

/** An invitation's link, which this view alone holds: closing it is the end of it. */
export function LinkOnce({
  email,
  name,
  link,
  confirms,
  onDone,
}: {
  email: string;
  /** What the person is invited to. */
  name: string;
  link: string;
  /** The server sends mail, so the person confirms the address by mail before they join. */
  confirms: boolean;
  onDone: () => void;
}) {
  const { t } = useLingui();
  return (
    <div className="flex flex-col gap-4">
      <p>
        {confirms ? (
          <Trans id="invite.link.confirms">
            They confirm <DirText dir="ltr">{email}</DirText> by mail before they join. You see this link only
            once.
          </Trans>
        ) : (
          <Trans id="invite.link.anyone">
            Anyone with this link can join as <DirText dir="ltr">{email}</DirText>. You see it only once.
          </Trans>
        )}
      </p>
      <SendLink
        link={link}
        message={t({ id: "send_link.invitation", message: `You are invited to ${name}. Join here:` })}
      />
      <p className="text-sm text-text-muted">
        <Trans id="invite.link.lost">If it gets lost, choose “New link” under Pending invitations.</Trans>
      </p>
      <div className="flex justify-end">
        <Button onPress={onDone}>
          <Trans id="invite.link.done">Done</Trans>
        </Button>
      </div>
    </div>
  );
}
