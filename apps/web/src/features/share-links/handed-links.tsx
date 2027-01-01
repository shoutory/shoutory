import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { z } from "zod";
import type { ShellWords } from "../../auth/auth-copy";
import { useStepUp } from "../../auth/step-up";
import { type ApiError, request } from "../../http/client";
import type { Workspace } from "../../shell/shell-data";
import { Button } from "../../ui/button";
import { ConfirmChange, changeCopy, useChange, useSubmissionKey } from "../../ui/change-actions";
import { Dialog } from "../../ui/dialog";
import { DirText } from "../../ui/dir-text";
import { ErrorPanel } from "../../ui/error-panel";
import { SendLink } from "../../ui/send-link";
import { Switch } from "../../ui/switch";

export const handedSchema = z.object({ enabled: z.boolean() });
export const handedLink = z.object({ url: z.string() });

/** Whether the team may copy review links. Turning it off asks first: it ends every link copied by hand. */
export function HandedSwitch({
  workspace,
  enabled,
  onChanged,
}: {
  workspace: Workspace;
  enabled: boolean;
  onChanged: () => void;
}) {
  const stepUp = useStepUp();
  const [asking, setAsking] = useState(false);
  const set = async (value: boolean) => {
    await stepUp(() =>
      request(handedSchema, `/api/v1/workspaces/${workspace.id}/portal/handed-links`, {
        method: "PUT",
        body: { enabled: value },
      }),
    );
    onChanged();
  };
  const turnOn = useChange(() => set(true));
  return (
    <div className="flex max-w-prose flex-col gap-2">
      <Switch
        label={<Trans id="share_links.handed.label">The team may copy approval links and send them</Trans>}
        isSelected={enabled}
        busy={turnOn.pending}
        busyText={<Trans id="share_links.handed.saving">Saving…</Trans>}
        onChange={(next) => (next ? void turnOn.run() : setAsking(true))}
      />
      <p className="text-sm text-text-muted">
        <Trans id="share_links.handed.effect">
          Whoever holds a copied link can open it and approve as the client. Each approval through it names
          who made it.
        </Trans>
      </p>
      {turnOn.failure ? (
        <ErrorPanel focusOnMount error={turnOn.failure} {...changeCopy(turnOn.failure)} />
      ) : null}
      <ConfirmChange
        title={<Trans id="share_links.handed.off_title">Stop copying approval links?</Trans>}
        label={<Trans id="share_links.handed.off">Stop and end them</Trans>}
        isOpen={asking}
        onClose={() => setAsking(false)}
        run={() => set(false)}
        onDone={() => undefined}
      >
        <Trans id="share_links.handed.off_body">Links copied by hand stop working at once.</Trans>
      </ConfirmChange>
    </div>
  );
}

/** The contact a link is about to be shown for. */
export interface LinkTarget {
  readonly id: string;
  readonly name: string;
}

function useMake(workspace: Workspace, target: LinkTarget | null, onMade: () => void) {
  const [url, setUrl] = useState<string | null>(null);
  const submission = useSubmissionKey();
  const make = useChange(
    async () => {
      const body = { contact_id: target?.id };
      const made = await request(handedLink, `/api/v1/workspaces/${workspace.id}/portal/grants/handed`, {
        method: "POST",
        body,
        idempotencyKey: submission.keyFor(body),
      });
      submission.done();
      setUrl(made.url);
      onMade();
    },
    (error) => {
      // The link was made and its answer lost: a new press is a new request, which replaces it.
      if (error.details?.reason === "idempotency_key_consumed") {
        submission.done();
        onMade();
      }
    },
  );
  const clear = () => {
    setUrl(null);
    make.reset();
  };
  return { url, make, clear };
}

function Ask({
  make,
  copyFor,
  onClose,
}: {
  make: ReturnType<typeof useMake>["make"];
  copyFor: (error: ApiError) => ShellWords;
  onClose: () => void;
}) {
  const spent = make.failure?.details?.reason === "idempotency_key_consumed";
  return (
    <div className="flex flex-col gap-5">
      <p>
        {spent ? (
          <Trans id="share_links.handed.spent">
            The link was already made. It was shown only once: show a new one if you did not copy it.
          </Trans>
        ) : (
          <Trans id="share_links.handed.before">
            Send it only to the client: whoever holds it can approve as them, and the approval is recorded as
            handed over by you. It opens once, on one device, and works for 14 days. If you open it yourself,
            the client sees it as already opened. The link the client has now stops working.
          </Trans>
        )}
      </p>
      {make.failure && !spent ? (
        <ErrorPanel focusOnMount error={make.failure} {...copyFor(make.failure)} />
      ) : null}
      <div className="flex flex-wrap gap-3">
        <Button
          rank="primary"
          data-testid="handed-make"
          busy={make.pending}
          aria-disabled={make.pending || !make.online}
          onPress={() => void make.run()}
        >
          {spent ? (
            <Trans id="share_links.handed.show_new">Show a new link</Trans>
          ) : (
            <Trans id="share_links.handed.show_the">Show the link</Trans>
          )}
        </Button>
        <Button aria-disabled={make.pending} onPress={onClose}>
          <Trans id="members.dismiss">Not now</Trans>
        </Button>
      </div>
    </div>
  );
}

function Shown({ url, workspace, onDone }: { url: string; workspace: Workspace; onDone: () => void }) {
  const { t } = useLingui();
  const { name } = workspace;
  return (
    <div className="flex flex-col gap-4">
      <p>
        <Trans id="share_links.handed.once">You see this link only once.</Trans>
      </p>
      <SendLink
        link={url}
        message={t({ id: "send_link.review", message: `Review the posts of ${name}:` })}
        testId="handed-link"
      />
      <div className="flex justify-end">
        <Button onPress={onDone}>
          <Trans id="invite.link.done">Done</Trans>
        </Button>
      </div>
    </div>
  );
}

/** Says what a copied link does before it makes one, then shows it once; it closes only on its own buttons. */
export function HandedLinkDialog({
  workspace,
  target,
  copyFor,
  onMade,
  onClose,
}: {
  workspace: Workspace;
  target: LinkTarget | null;
  copyFor: (error: ApiError) => ShellWords;
  onMade: () => void;
  onClose: () => void;
}) {
  const { url, make, clear } = useMake(workspace, target, onMade);
  const close = () => {
    clear();
    onClose();
  };
  const contact = target?.name ?? "";
  return (
    <Dialog
      title={
        <Trans id="share_links.handed.title">
          A link for <DirText>{contact}</DirText>
        </Trans>
      }
      isOpen={target !== null}
      onOpenChange={(open) => !open && close()}
      locked={make.pending || url !== null}
    >
      {url === null ? (
        <Ask make={make} copyFor={copyFor} onClose={close} />
      ) : (
        <Shown url={url} workspace={workspace} onDone={close} />
      )}
    </Dialog>
  );
}
