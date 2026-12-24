import { Trans, useLingui } from "@lingui/react/macro";
import { type ReactNode, useState } from "react";
import { z } from "zod";
import { useStepUp } from "../auth/step-up";
import { type ApiError, request } from "../http/client";
import { changeCopy, useChange } from "../settings/member-actions";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { DirText } from "../ui/dir-text";
import { ErrorPanel } from "../ui/error-panel";
import { SendLink } from "../ui/send-link";

const made = z.object({ link: z.string() });

type Words = { what: ReactNode; meaning: ReactNode };
const REFUSED: Record<string, Words> = {
  self: {
    what: <Trans id="admin.password_link.self.what">This is your own account</Trans>,
    meaning: <Trans id="admin.password_link.self.meaning">Change your password on your account page.</Trans>,
  },
  admin: {
    what: <Trans id="admin.password_link.admin.what">This person is an instance admin</Trans>,
    meaning: (
      <Trans id="admin.password_link.admin.meaning">
        Run the admin link command on the server with their address.
      </Trans>
    ),
  },
  suspended: {
    what: <Trans id="admin.password_link.suspended.what">This account is suspended</Trans>,
    meaning: <Trans id="admin.password_link.suspended.meaning">Lift the suspension first.</Trans>,
  },
  sso: {
    what: <Trans id="auth.copy.admin_held.what">This address signs in with a company account</Trans>,
    meaning: (
      <Trans id="admin.password_link.sso.meaning">
        They sign in through their company, so there is no password to set.
      </Trans>
    ),
  },
  mail_set_up: {
    what: <Trans id="admin.password_link.mail.what">This server sends mail</Trans>,
    meaning: (
      <Trans id="admin.password_link.mail.meaning">They can set a new password from the sign-in page.</Trans>
    ),
  },
};
const wordsFor = (error: ApiError): Words => REFUSED[error.details?.reason ?? ""] ?? changeCopy(error);

/** A link that sets one person's password, for an instance that sends no mail. It is shown once. */
export function PasswordLink({ user }: { user: { id: string; name: string } }) {
  const { t } = useLingui();
  const stepUp = useStepUp();
  const [link, setLink] = useState<string | null>(null);
  const make = useChange(async () => {
    const path = `/api/v1/admin/users/${user.id}/password-link`;
    const answer = await stepUp(() => request(made, path, { method: "POST", body: {} }));
    setLink(answer.link);
  });
  return (
    <div className="flex flex-col items-start gap-2">
      <Button
        data-testid={`password-link-${user.id}`}
        busy={make.pending}
        aria-disabled={make.pending || !make.online}
        onPress={() => void make.run()}
      >
        <Trans id="admin.users.password_link">New password link</Trans>
        <span className="sr-only">
          {" "}
          <DirText>{user.name}</DirText>
        </span>
      </Button>
      {make.failure ? <ErrorPanel focusOnMount error={make.failure} {...wordsFor(make.failure)} /> : null}
      <Dialog
        title={
          <Trans id="admin.password_link.title">
            New password link for <DirText>{user.name}</DirText>
          </Trans>
        }
        isOpen={link !== null}
        onOpenChange={(open) => !open && setLink(null)}
        locked
      >
        <div className="flex flex-col gap-4">
          <p>
            <Trans id="admin.password_link.once">You see this link only once.</Trans>
          </p>
          <SendLink
            link={link ?? ""}
            message={t({ id: "send_link.password", message: "Set your new password here:" })}
          />
          <div className="flex justify-end">
            <Button onPress={() => setLink(null)}>
              <Trans id="invite.link.done">Done</Trans>
            </Button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}
