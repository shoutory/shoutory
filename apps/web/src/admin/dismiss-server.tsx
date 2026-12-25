import { Trans } from "@lingui/react/macro";
import { useState } from "react";
import { z } from "zod";
import { keyedPost } from "../http/client";
import { changeCopy, useChange } from "../settings/member-actions";
import { Button } from "../ui/button";
import { SrName } from "../ui/dir-text";
import { ErrorPanel } from "../ui/error-panel";

const dismissed = z.object({ id: z.string() });

/** Takes a vanished server off the list; a server that reports again comes back by itself. */
export function DismissServer({ id, name, onGone }: { id: string; name: string; onGone: () => void }) {
  const [post] = useState(keyedPost);
  const dismiss = useChange(
    async () => {
      await post(dismissed, `/api/v1/admin/copies/${encodeURIComponent(id)}/dismiss`, undefined);
      onGone();
    },
    // Refused because it is gone already, or runs again: the next read shows which.
    (error) => {
      if (error.status === 404 || error.status === 409) onGone();
    },
  );
  return (
    <div className="flex flex-col items-start gap-2">
      <Button
        data-testid={`dismiss-${id}`}
        className="bg-surface text-text"
        busy={dismiss.pending}
        aria-disabled={dismiss.pending || !dismiss.online}
        onPress={() => void dismiss.run()}
      >
        <Trans id="admin.monitoring.dismiss">Dismiss</Trans>
        <SrName>{name}</SrName>
      </Button>
      {dismiss.failure ? (
        <ErrorPanel focusOnMount error={dismiss.failure} {...changeCopy(dismiss.failure)} />
      ) : null}
    </div>
  );
}
