import { Trans } from "@lingui/react/macro";
import { useEffect, useState } from "react";
import { Link, useParams, useRevalidator } from "react-router";
import { z } from "zod";
import { useLoad } from "../account/use-load";
import { useStepUp } from "../auth/step-up";
import { keyedPost } from "../http/client";
import { useCan, useShellData } from "../shell/shell-data";
import { BANNER_ROOM } from "../ui/banner";
import { Button } from "../ui/button";
import { changeCopy, Listed, useChange } from "../ui/change-actions";
import { DirText } from "../ui/dir-text";
import { ErrorPanel } from "../ui/error-panel";
import { LocalizedDateTime } from "../ui/localized";
import { ArchivedBanner } from "./archive";
import { TypedConfirm } from "./typed-confirm";

const graceSchema = z.object({ requested_at: z.string().nullable(), purge_after: z.string().nullable() });
const started = z.object({ id: z.string(), purge_after: z.string() });
const restored = z.object({ id: z.string() });

// The banner and the page read the same answer, so both are told when it changed.
const CHANGED = "shoutory:deletion-changed";
const announceChange = () => window.dispatchEvent(new Event(CHANGED));

function useGrace(workspace: string) {
  const load = useLoad(graceSchema, `/api/v1/workspaces/${workspace}/deletion`);
  const { refresh } = load;
  useEffect(() => {
    window.addEventListener(CHANGED, refresh);
    return () => window.removeEventListener(CHANGED, refresh);
  }, [refresh]);
  return load;
}

const GraceDay = ({ day }: { day: string }) => <LocalizedDateTime value={new Date(day)} />;

function useRestore(workspace: string) {
  const stepUp = useStepUp();
  const revalidator = useRevalidator();
  const [post] = useState(keyedPost);
  return useChange(async () => {
    await stepUp(() => post(restored, `/api/v1/workspaces/${workspace}/deletion/restore`, undefined));
    announceChange();
    await revalidator.revalidate();
    requestAnimationFrame(() => document.getElementById("main")?.focus());
  });
}

function RestoreButton({ workspace }: { workspace: string }) {
  const restore = useRestore(workspace);
  return (
    <div className="flex flex-col items-start gap-2">
      <Button
        data-testid="deletion-restore"
        busy={restore.pending}
        aria-disabled={restore.pending || !restore.online}
        onPress={() => void restore.run()}
      >
        <Trans id="danger.restore">Restore this workspace</Trans>
      </Button>
      {restore.failure ? (
        <ErrorPanel focusOnMount error={restore.failure} {...changeCopy(restore.failure)} />
      ) : null}
    </div>
  );
}

/** What every screen of a workspace in its grace shows: the day it goes, and for the Owner the way back. */
function DeletionBanner({
  workspace,
  name,
  purgeAfter,
}: {
  workspace: string;
  name: string;
  purgeAfter: string;
}) {
  const mayRestore = useCan(workspace, "workspace.danger");
  return (
    <section
      data-testid="deletion-banner"
      className={`flex flex-col items-start gap-3 rounded-md border border-danger bg-danger-bg p-4 ${BANNER_ROOM}`}
    >
      <p>
        <Trans id="danger.banner">
          <DirText>{name}</DirText> will be deleted for good after <GraceDay day={purgeAfter} />. Until then
          it is read-only and closed to clients.
        </Trans>
      </p>
      {mayRestore ? <RestoreButton workspace={workspace} /> : null}
    </section>
  );
}

// A deletion archives the workspace, so only an archived one can be in its grace and only it asks.
function ArchivedWorkspaceBanner({ workspace, name }: { workspace: string; name: string }) {
  const grace = useGrace(workspace);
  if (grace.state.status === "loading")
    return <div aria-hidden="true" data-testid="banner-room" className={BANNER_ROOM} />;
  if (grace.state.status === "done" && grace.state.data.purge_after !== null)
    return <DeletionBanner workspace={workspace} name={name} purgeAfter={grace.state.data.purge_after} />;
  return <ArchivedBanner />;
}

/** The banner of the workspace that is open: its deletion grace, or else its archive. */
export function WorkspaceBanners() {
  const { ws } = useParams();
  const data = useShellData();
  const current = "error" in data ? undefined : data.workspaces.find((one) => one.id === ws);
  if (!current?.archived_at) return null;
  return <ArchivedWorkspaceBanner workspace={current.id} name={current.name} />;
}

function DeleteAction({ workspace, name }: { workspace: string; name: string }) {
  const stepUp = useStepUp();
  const revalidator = useRevalidator();
  const [open, setOpen] = useState(false);
  const [post] = useState(keyedPost);
  const run = async (typed: string) => {
    await stepUp(() => post(started, `/api/v1/workspaces/${workspace}/deletion`, { typed_name: typed }));
    announceChange();
    await revalidator.revalidate();
    requestAnimationFrame(() => document.getElementById("main")?.focus());
  };
  return (
    <>
      <Button rank="danger" data-testid="deletion-open" onPress={() => setOpen(true)}>
        <Trans id="danger.delete">Delete this workspace</Trans>
      </Button>
      <TypedConfirm
        title={
          <Trans id="danger.dialog_title">
            Delete <DirText>{name}</DirText>?
          </Trans>
        }
        expected={name}
        label={<Trans id="danger.dialog_confirm">Delete workspace</Trans>}
        isOpen={open}
        onClose={() => setOpen(false)}
        run={run}
      >
        <p>
          <Trans id="danger.dialog_effect">
            The workspace becomes read-only and closed to clients for 30 days. After that its posts, media,
            connections and members are deleted for good. Nothing is deleted before then.
          </Trans>
        </p>
        <p>
          <Trans id="danger.dialog_kept">
            The audit log is kept. You can restore the workspace until the 30 days end.
          </Trans>
        </p>
      </TypedConfirm>
    </>
  );
}

function DangerBody({ workspace, name }: { workspace: string; name: string }) {
  const mayDelete = useCan(workspace, "workspace.danger");
  const grace = useGrace(workspace);
  return (
    <Listed state={grace.state} reload={grace.reload} shape="form">
      {(state) => (
        <section className="flex max-w-prose flex-col gap-5">
          {state.purge_after !== null ? (
            <p data-testid="deletion-state">
              <Trans id="danger.pending">
                Deletion was asked for this workspace. It is deleted for good after{" "}
                <GraceDay day={state.purge_after} />.
              </Trans>
            </p>
          ) : (
            <p>
              <Trans id="danger.intro">
                Deleting a workspace keeps it for 30 days, read-only and closed to clients, and then removes
                it for good.
              </Trans>
            </p>
          )}
          <p>
            <Trans id="danger.export_first">Export the data first if you want to keep a copy.</Trans>{" "}
            <Link className="text-link underline" to={`/w/${workspace}/settings/data`}>
              <Trans id="danger.export_link">Go to the data export</Trans>
            </Link>
          </p>
          {!mayDelete ? (
            <p data-testid="deletion-owner-only" className="text-text-muted">
              <Trans id="danger.owner_only">Only the Owner of this workspace can delete or restore it.</Trans>
            </p>
          ) : state.purge_after !== null ? (
            <RestoreButton workspace={workspace} />
          ) : (
            <DeleteAction workspace={workspace} name={name} />
          )}
        </section>
      )}
    </Listed>
  );
}

export function DangerPage() {
  const { ws } = useParams();
  const data = useShellData();
  const current = "error" in data ? undefined : data.workspaces.find((one) => one.id === ws);
  return (
    <>
      <h1 className="font-heading text-2xl">
        <Trans id="danger.title">Delete workspace</Trans>
      </h1>
      {current ? <DangerBody workspace={current.id} name={current.name} /> : null}
    </>
  );
}
