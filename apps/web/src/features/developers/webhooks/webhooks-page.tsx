import { Trans } from "@lingui/react/macro";
import { useState } from "react";
import { useParams } from "react-router";
import { z } from "zod";
import { useLoad } from "../../../account/use-load";
import { useStepUp } from "../../../auth/step-up";
import { request, requestPages } from "../../../http/client";
import { NotFoundPage } from "../../../pages/system-pages";
import { ConfirmChange, Listed, useHeadingFocus, useSubmissionKey } from "../../../settings/member-actions";
import { useShellData } from "../../../shell/shell-data";
import { Button } from "../../../ui/button";
import { DirText } from "../../../ui/dir-text";
import { EmptyState } from "../../../ui/empty-state";
import { EndpointDialog } from "./endpoint-dialog";
import { EndpointItem } from "./endpoint-item";
import { SecretShown } from "./secret-shown";
import {
  deletedSchema,
  type Endpoint,
  endpointPath,
  endpointSchema,
  endpointsPath,
  ifMatch,
  type Saved,
  savedSchema,
} from "./webhooks-data";
import { OldestSecretStops, writeCopy } from "./write-copy";

const listSchema = z.array(endpointSchema);
const readAll = (_schema: z.ZodType<Endpoint[]>, path: string) => requestPages(listSchema, path);

type Open =
  | { readonly mode: "add" }
  | { readonly mode: "edit" | "rotate" | "delete"; readonly endpoint: Endpoint }
  | null;

interface DialogProps {
  workspace: string;
  open: Open;
  onClose: () => void;
  onDone: () => void;
  onSecret: (saved: Saved) => void;
}

function RotateDialog({ workspace, open, onClose, onDone, onSecret }: DialogProps) {
  const stepUp = useStepUp();
  const submission = useSubmissionKey();
  const endpoint = open?.mode === "rotate" ? open.endpoint : null;
  const address = endpoint?.url ?? "";
  // The server answers an end time only while the overlap runs.
  const overlap = Boolean(endpoint?.overlap_until);
  return (
    <ConfirmChange
      title={<Trans id="webhooks.rotate.title">Rotate the signing secret?</Trans>}
      label={<Trans id="webhooks.rotate.confirm">Rotate secret</Trans>}
      isOpen={endpoint !== null}
      onClose={onClose}
      copyFor={(error) => writeCopy(error, { overlap })}
      run={async () => {
        const key = submission.keyFor([endpoint?.id, endpoint?.version]);
        const saved = await stepUp(() =>
          request(savedSchema, `${endpointPath(workspace, endpoint?.id ?? "")}/rotate-secret`, {
            method: "POST",
            body: {},
            idempotencyKey: key,
          }),
        );
        submission.done();
        onSecret(saved);
      }}
      onDone={onDone}
    >
      <Trans id="webhooks.rotate.impact">
        A new secret is shown once. The old one keeps working for 24 hours, so you can change your receiver
        without losing events. Address: <DirText dir="ltr">{address}</DirText>
      </Trans>
      {overlap ? (
        <span className="mt-3 block">
          <OldestSecretStops />
        </span>
      ) : null}
    </ConfirmChange>
  );
}

function DeleteDialog({ workspace, open, onClose, onDone }: DialogProps) {
  const submission = useSubmissionKey();
  const endpoint = open?.mode === "delete" ? open.endpoint : null;
  const address = endpoint?.url ?? "";
  return (
    <ConfirmChange
      title={<Trans id="webhooks.delete.title">Delete the endpoint?</Trans>}
      label={<Trans id="webhooks.delete.confirm">Delete endpoint</Trans>}
      isOpen={endpoint !== null}
      onClose={onClose}
      copyFor={writeCopy}
      run={async () => {
        await request(deletedSchema, endpointPath(workspace, endpoint?.id ?? ""), {
          method: "DELETE",
          headers: ifMatch(endpoint?.version ?? 0),
          idempotencyKey: submission.keyFor([endpoint?.id, endpoint?.version]),
        });
        submission.done();
      }}
      onDone={onDone}
    >
      <Trans id="webhooks.delete.impact">
        No more events are sent to <DirText dir="ltr">{address}</DirText>. This cannot be undone.
      </Trans>
    </ConfirmChange>
  );
}

function Dialogs(props: DialogProps) {
  const { workspace, open, onClose, onDone, onSecret } = props;
  return (
    <>
      {open?.mode === "add" || open?.mode === "edit" ? (
        <EndpointDialog
          workspace={workspace}
          {...(open.mode === "edit" ? { endpoint: open.endpoint } : {})}
          onClose={onClose}
          onSaved={(saved) => {
            onClose();
            onSecret(saved);
            onDone();
          }}
        />
      ) : null}
      <RotateDialog {...props} />
      <DeleteDialog {...props} />
    </>
  );
}

function Endpoints({ workspace }: { workspace: string }) {
  const heading = useHeadingFocus();
  const { state, reload, refresh } = useLoad(listSchema, endpointsPath(workspace), 0, readAll);
  const [open, setOpen] = useState<Open>(null);
  const [shown, setShown] = useState<Saved | null>(null);
  const done = () => {
    refresh();
    heading.move();
  };
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 ref={heading.ref} tabIndex={-1} className="font-heading text-2xl outline-none">
          <Trans id="webhooks.title">Webhooks</Trans>
        </h1>
        <Button data-testid="webhook-new" onPress={() => setOpen({ mode: "add" })}>
          <Trans id="webhooks.new">Add endpoint</Trans>
        </Button>
      </div>
      <p className="mt-2 max-w-prose text-text-muted">
        <Trans id="webhooks.intro">
          Shoutory sends the events you choose to your own https address, signed with a secret.
        </Trans>
      </p>
      <Listed state={state} reload={reload} shape="cards" reserve="min-h-56">
        {(endpoints) =>
          endpoints.length === 0 ? (
            <EmptyState kind="first-use" title={<Trans id="webhooks.empty_title">No endpoints yet</Trans>}>
              <Trans id="webhooks.empty_body">Add an endpoint to receive events.</Trans>
            </EmptyState>
          ) : (
            <ul data-testid="webhooks-list">
              {endpoints.map((endpoint) => (
                <EndpointItem
                  key={endpoint.id}
                  workspace={workspace}
                  endpoint={endpoint}
                  onChanged={done}
                  onEdit={() => setOpen({ mode: "edit", endpoint })}
                  onRotate={() => setOpen({ mode: "rotate", endpoint })}
                  onDelete={() => setOpen({ mode: "delete", endpoint })}
                />
              ))}
            </ul>
          )
        }
      </Listed>
      <Dialogs
        workspace={workspace}
        open={open}
        onClose={() => setOpen(null)}
        onDone={done}
        onSecret={(saved) => setShown(saved.secret === undefined ? null : saved)}
      />
      {shown?.secret ? (
        <SecretShown
          secret={shown.secret}
          unresolved={shown.notes?.includes("could_not_be_resolved_yet") ?? false}
          onDone={() => {
            setShown(null);
            done();
          }}
        />
      ) : null}
    </>
  );
}

export function WebhooksPage() {
  const { ws } = useParams();
  const data = useShellData();
  if ("error" in data)
    return (
      <h1 className="font-heading text-2xl">
        <Trans id="webhooks.title">Webhooks</Trans>
      </h1>
    );
  const workspace = data.workspaces.find((candidate) => candidate.id === ws);
  if (!workspace) return <NotFoundPage />;
  if (!workspace.permissions.includes("developers.manage")) {
    return (
      <>
        <h1 className="font-heading text-2xl">
          <Trans id="webhooks.title">Webhooks</Trans>
        </h1>
        <p>
          <Trans id="webhooks.need_permission">
            You need the permission to manage developer tools to see webhooks. Ask an owner or admin of this
            workspace.
          </Trans>
        </p>
      </>
    );
  }
  return <Endpoints workspace={workspace.id} />;
}
