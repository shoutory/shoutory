import { Trans } from "@lingui/react/macro";
import { useState } from "react";
import { Link, useParams, useRevalidator } from "react-router";
import { z } from "zod";
import { useLoad } from "../account/use-load";
import { useStepUp } from "../auth/step-up";
import { keyedPost } from "../http/client";
import { changeCopy, Listed, useChange } from "../settings/member-actions";
import { TypedConfirm } from "../settings/typed-confirm";
import { useShellData } from "../shell/shell-data";
import { Button } from "../ui/button";
import { DirText } from "../ui/dir-text";
import { ErrorPanel } from "../ui/error-panel";
import { LocalizedDateTime } from "../ui/localized";

// A link that stands alone in a list keeps a 24 px target.
const LIST_LINK = "inline-flex min-h-6 min-w-6 pointer-coarse:min-h-11 items-center text-link underline";

const graceSchema = z.object({ requested_at: z.string().nullable(), purge_after: z.string().nullable() });
const started = z.object({ id: z.string(), purge_after: z.string() });
const restored = z.object({ id: z.string() });

function RestoreButton({ organization, onDone }: { organization: string; onDone: () => void }) {
  const stepUp = useStepUp();
  const revalidator = useRevalidator();
  const [post] = useState(keyedPost);
  const restore = useChange(async () => {
    await stepUp(() => post(restored, `/api/v1/organizations/${organization}/deletion/restore`, undefined));
    onDone();
    await revalidator.revalidate();
  });
  return (
    <div className="flex flex-col items-start gap-2">
      <Button
        data-testid="org-deletion-restore"
        busy={restore.pending}
        aria-disabled={restore.pending || !restore.online}
        onPress={() => void restore.run()}
      >
        <Trans id="org_data.restore">Restore this organization</Trans>
      </Button>
      {restore.failure ? (
        <ErrorPanel focusOnMount error={restore.failure} {...changeCopy(restore.failure)} />
      ) : null}
    </div>
  );
}

function DeleteAction({
  organization,
  name,
  onDone,
}: {
  organization: string;
  name: string;
  onDone: () => void;
}) {
  const stepUp = useStepUp();
  const revalidator = useRevalidator();
  const [open, setOpen] = useState(false);
  const [post] = useState(keyedPost);
  const run = async (typed: string) => {
    await stepUp(() =>
      post(started, `/api/v1/organizations/${organization}/deletion`, { typed_name: typed }),
    );
    onDone();
    await revalidator.revalidate();
    requestAnimationFrame(() => document.getElementById("main")?.focus());
  };
  return (
    <>
      <Button data-testid="org-deletion-open" onPress={() => setOpen(true)}>
        <Trans id="org_data.delete">Delete this organization</Trans>
      </Button>
      <TypedConfirm
        title={
          <Trans id="org_data.dialog_title">
            Delete <DirText>{name}</DirText>?
          </Trans>
        }
        expected={name}
        label={<Trans id="org_data.dialog_confirm">Delete organization</Trans>}
        isOpen={open}
        onClose={() => setOpen(false)}
        run={run}
      >
        <p>
          <Trans id="org_data.dialog_effect">
            Every workspace of the organization becomes read-only and closed to clients for 30 days. After
            that the workspaces and the organization are deleted for good. Nothing is deleted before then.
          </Trans>
        </p>
        <p>
          <Trans id="org_data.dialog_kept">
            The audit log is kept. You can restore the organization until the 30 days end.
          </Trans>
        </p>
      </TypedConfirm>
    </>
  );
}

function WorkspaceExports({ organization }: { organization: string }) {
  const data = useShellData();
  const own = "error" in data ? [] : data.workspaces.filter((one) => one.organization_id === organization);
  return (
    <section className="flex flex-col gap-2">
      <h2 className="text-md font-medium">
        <Trans id="org_data.exports_title">Export before deleting</Trans>
      </h2>
      <p>
        <Trans id="org_data.exports_hint">Each workspace is exported on its own page.</Trans>
      </p>
      <ul className="flex flex-col gap-1">
        {own.map((workspace) => (
          <li key={workspace.id}>
            <Link className={LIST_LINK} to={`/w/${workspace.id}/settings/data`}>
              <DirText>{workspace.name}</DirText>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Body({ organization, name }: { organization: string; name: string }) {
  const grace = useLoad(graceSchema, `/api/v1/organizations/${organization}/deletion`);
  const { refresh } = grace;
  return (
    <Listed state={grace.state} reload={grace.reload} shape="form">
      {(state) => (
        <section className="flex max-w-prose flex-col gap-5">
          {state.purge_after !== null ? (
            <>
              <p data-testid="org-deletion-state">
                <Trans id="org_data.pending">
                  Deletion was asked for this organization. It is deleted for good after{" "}
                  <LocalizedDateTime value={new Date(state.purge_after)} timeZone="UTC" />. Until then its
                  workspaces are read-only and closed to clients.
                </Trans>
              </p>
              <RestoreButton organization={organization} onDone={refresh} />
            </>
          ) : (
            <>
              <p>
                <Trans id="org_data.intro">
                  Deleting an organization keeps it and its workspaces for 30 days, read-only and closed to
                  clients, and then removes them for good.
                </Trans>
              </p>
              <WorkspaceExports organization={organization} />
              <DeleteAction organization={organization} name={name} onDone={refresh} />
            </>
          )}
        </section>
      )}
    </Listed>
  );
}

export function OrganizationDataPage() {
  const { org = "" } = useParams();
  const data = useShellData();
  const current = "error" in data ? undefined : data.organizations.find((one) => one.id === org);
  return (
    <>
      <h1 className="font-heading text-2xl">
        <Trans id="org_data.title">Organization data</Trans>
      </h1>
      {current?.org_role === "owner" ? (
        <Body organization={org} name={current.name} />
      ) : (
        <p data-testid="org-data-owner-only" className="text-text-muted">
          <Trans id="org_data.owner_only">
            Only the Owner of this organization can delete or restore it.
          </Trans>
        </p>
      )}
    </>
  );
}
