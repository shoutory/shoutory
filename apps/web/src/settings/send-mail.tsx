import { Trans } from "@lingui/react/macro";
import { useState } from "react";
import { useInstanceMode } from "../auth/instance-mode";
import { Switch } from "../ui/switch";

const MAIL_GUIDE = "https://github.com/shoutory/shoutory/blob/main/README.md#mail";

/**
 * Whether an invitation goes by mail. A server with no mail offers no choice; when that could not be read, the first
 * refusal of a mail turns the form to showing the link.
 */
export function useSendMail() {
  const mode = useInstanceMode();
  const [wanted, setWanted] = useState(true);
  const [refused, setRefused] = useState(false);
  const offered = mode.mail && !refused;
  return {
    offered,
    send: offered && wanted,
    /** The server is known to send mail, so a shown link still has its address confirmed by mail. */
    confirms: mode.known && offered,
    wanted,
    setWanted,
    refuse: () => setRefused(true),
  };
}

export function SendMailChoice({ mail }: { mail: ReturnType<typeof useSendMail> }) {
  if (!mail.offered) {
    return (
      <p role="status" className="text-sm text-text-muted">
        <Trans id="invite.no_mail">This server sends no mail. You get a link to send yourself.</Trans>{" "}
        <a
          href={MAIL_GUIDE}
          target="_blank"
          rel="noreferrer"
          className="inline-flex min-h-6 pointer-coarse:min-h-11 items-center text-link underline"
        >
          <Trans id="invite.mail_guide">How to set up mail (opens in a new tab)</Trans>
        </a>
      </p>
    );
  }
  return (
    <Switch
      label={<Trans id="invite.send_mail">Send the invitation by mail</Trans>}
      isSelected={mail.wanted}
      onChange={mail.setWanted}
    />
  );
}

export function InviteSubmitWords({ send }: { send: boolean }) {
  return send ? (
    <Trans id="invite.send">Send invitation</Trans>
  ) : (
    <Trans id="invite.create_link">Create invitation link</Trans>
  );
}
