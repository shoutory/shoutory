import { Trans } from "@lingui/react/macro";
import { ApiError } from "../http/client";
import { Button } from "../ui/button";
import { DirText } from "../ui/dir-text";

const alreadyEnded = (error: unknown) =>
  error instanceof ApiError && error.details?.reason === "already_ended";

/** The words for a change to an invitation that was accepted or revoked elsewhere. */
export function endedCopy(error: ApiError) {
  if (!alreadyEnded(error)) return undefined;
  return {
    what: <Trans id="invitations.ended.what">That invitation is no longer pending</Trans>,
    meaning: (
      <Trans id="invitations.ended.meaning">It was accepted or revoked already. Nothing was changed.</Trans>
    ),
  };
}

/** Runs a change and reads the list again, also when the invitation had already ended: it leaves at once. */
export async function thenReadAgain<T>(refresh: () => void, call: () => Promise<T>): Promise<T> {
  try {
    const done = await call();
    refresh();
    return done;
  } catch (error) {
    if (alreadyEnded(error)) refresh();
    throw error;
  }
}

/** What can be done with a pending invitation; each button also names whose it is. */
export function InvitationActions({
  email,
  onNewLink,
  onRevoke,
}: {
  email: string;
  onNewLink: () => void;
  onRevoke: () => void;
}) {
  const whose = (
    <span className="sr-only">
      {" "}
      <DirText dir="ltr">{email}</DirText>
    </span>
  );
  return (
    <div className="flex flex-wrap gap-2">
      <Button onPress={onNewLink}>
        <Trans id="invitations.new_link">New link</Trans>
        {whose}
      </Button>
      <Button onPress={onRevoke}>
        <Trans id="invitations.revoke">Revoke</Trans>
        {whose}
      </Button>
    </div>
  );
}
