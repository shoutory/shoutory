import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { z } from "zod";
import type { ShellWords } from "../auth/auth-copy";
import { useStepUp } from "../auth/step-up";
import { type ApiError, request } from "../http/client";
import { Button } from "../ui/button";
import { changeCopy, useChange } from "../ui/change-actions";
import { Dialog } from "../ui/dialog";
import { DirText } from "../ui/dir-text";
import { ErrorPanel } from "../ui/error-panel";
import { SendLink } from "../ui/send-link";

const made = z.object({ link: z.string(), expires_in_seconds: z.number() });
type Made = z.infer<typeof made>;

const REFUSED: Record<string, ShellWords> = {
  self: { what: <Trans id="admin.password_link.self.what">This is your own account</Trans> },
  admin: { what: <Trans id="admin.password_link.admin.what">This person is an instance admin</Trans> },
  suspended: { what: <Trans id="admin.password_link.suspended.what">This account is suspended</Trans> },
  sso: { what: <Trans id="auth.copy.admin_held.what">This address signs in with a company account</Trans> },
  mail_set_up: { what: <Trans id="admin.password_link.mail.what">This server sends mail</Trans> },
};
const wordsFor = (error: ApiError): ShellWords => REFUSED[error.details?.reason ?? ""] ?? changeCopy(error);

/** A link that sets one person's password, for an instance that sends no mail. It is shown once. */
export function PasswordLink({ user }: { user: { id: string; name: string } }) {
  const { t } = useLingui();
  const stepUp = useStepUp();
  const [link, setLink] = useState<Made | null>(null);
  const make = useChange(async () => {
    const path = `/api/v1/admin/users/${user.id}/password-link`;
    setLink(await stepUp(() => request(made, path, { method: "POST", body: {} })));
  });
  const minutes = Math.round((link?.expires_in_seconds ?? 0) / 60);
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
            <Trans id="admin.password_link.once">You see this link only once.</Trans>{" "}
            {t({
              id: "admin.password_link.lifetime",
              message: plural(minutes, { one: "It works for # minute.", other: "It works for # minutes." }),
            })}
          </p>
          <SendLink
            link={link?.link ?? ""}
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
