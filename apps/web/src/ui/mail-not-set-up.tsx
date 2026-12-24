import { Trans } from "@lingui/react/macro";
import { AdminCommand } from "../auth/admin-command";
import type { ApiError } from "../http/client";

export const isMailNotSetUp = (error: ApiError): boolean => error.details?.reason === "mail_not_set_up";

export const MailNotSetUpTitle = () => <Trans id="system.mail_off.title">Mail is not set up</Trans>;

/** The command is for whoever runs the server; a client or a member is told to ask that person. */
export function MailNotSetUpMeaning({ operator }: { operator: boolean }) {
  if (!operator) {
    return (
      <Trans id="system.mail_off.ask">
        Nothing was sent. Ask the person who runs this server to set up mail.
      </Trans>
    );
  }
  return (
    <>
      <Trans id="system.mail_off.meaning">
        Nothing was sent. The person who runs this server has to set up mail first. An admin who cannot sign
        in runs this on the server:
      </Trans>{" "}
      <AdminCommand forAccount />
    </>
  );
}
