import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useRef, useState } from "react";
import { useParams, useRevalidator } from "react-router";
import { z } from "zod";
import { request } from "../http/client";
import { useShellData, type Workspace } from "../shell/shell-data";
import { Button } from "../ui/button";
import { DirText } from "../ui/dir-text";
import { ErrorPanel } from "../ui/error-panel";
import { ConfirmChange, changeCopy, useChange } from "./member-actions";

const answer = z.object({ id: z.string(), archived_at: z.string().nullable() });

// The archived state shown is the one the lists read back after the answer, never a local guess. The pressed control is
// replaced or hidden by that answer, so focus moves to the page first and the lists are read again after it. With a
// confirm dialog this happens once the dialog has closed: an open dialog keeps the focus, and the page is focused a frame
// after the dialog hands focus back.
function useArchiveCall(workspace: Workspace, action: "archive" | "unarchive") {
  const revalidator = useRevalidator();
  return {
    send: async () => {
      await request(answer, `/api/v1/workspaces/${workspace.id}/${action}`, { method: "POST" });
    },
    refresh: () => revalidator.revalidate(),
  };
}

const focusMain = () => requestAnimationFrame(() => document.getElementById("main")?.focus());

const mayArchive = (workspace: Workspace) => workspace.permissions.includes("settings.manage");

/** A list states the reason once and each unavailable control points to it, instead of one note per row. */
export const archiveBlockedIn = (workspaces: Workspace[]) =>
  workspaces.some((workspace) => workspace.organization_type !== "personal" && !mayArchive(workspace));

export function ArchiveReason({ id }: { id: string }) {
  return (
    <p id={id} className="text-sm text-text-muted">
      <Trans id="archive.need_admin">Only an owner or admin can archive or restore.</Trans>
    </p>
  );
}

type Note = { noteId?: string | undefined };

function useCanArchive(workspace: Workspace, noteId: string | undefined) {
  const { t } = useLingui();
  if (mayArchive(workspace)) return {};
  if (noteId) return { "aria-disabled": true, "aria-describedby": noteId };
  const why = t({ id: "archive.need_admin", message: "Only an owner or admin can archive or restore." });
  return { "aria-disabled": true, reason: why };
}

function RestoreButton({ workspace, noteId }: { workspace: Workspace } & Note) {
  const blocked = useCanArchive(workspace, noteId);
  const { send, refresh } = useArchiveCall(workspace, "unarchive");
  const restore = useChange(async () => {
    await send();
    await refresh();
    focusMain();
  });
  return (
    <div className="flex flex-col items-start gap-2">
      <Button
        data-testid="workspace-restore"
        busy={restore.pending}
        aria-disabled={restore.pending || !restore.online}
        onPress={() => void restore.run()}
        {...blocked}
      >
        <Trans id="archive.restore">Restore</Trans>
        <span className="sr-only">
          {" "}
          <DirText>{workspace.name}</DirText>
        </span>
      </Button>
      {restore.failure ? (
        <ErrorPanel focusOnMount error={restore.failure} {...changeCopy(restore.failure)} />
      ) : null}
    </div>
  );
}

function ArchiveButton({ workspace, noteId }: { workspace: Workspace } & Note) {
  const blocked = useCanArchive(workspace, noteId);
  const [open, setOpen] = useState(false);
  const { send, refresh } = useArchiveCall(workspace, "archive");
  const archived = useRef(false);
  useEffect(() => {
    if (open || !archived.current) return;
    archived.current = false;
    focusMain();
    void refresh();
  }, [open, refresh]);
  const { name } = workspace;
  return (
    <>
      <Button data-testid="workspace-archive" onPress={() => setOpen(true)} {...blocked}>
        <Trans id="archive.archive">Archive</Trans>
        <span className="sr-only">
          {" "}
          <DirText>{name}</DirText>
        </span>
      </Button>
      <ConfirmChange
        title={
          <Trans id="archive.title">
            Archive <DirText>{name}</DirText>?
          </Trans>
        }
        label={<Trans id="archive.archive">Archive</Trans>}
        isOpen={open}
        onClose={() => setOpen(false)}
        run={send}
        onDone={() => {
          archived.current = true;
        }}
      >
        <Trans id="archive.impact">
          The workspace becomes read-only and nothing in it is published while it is archived. Posts already
          being published finish. Its history stays. Restore undoes this; a post whose time passed beyond the
          late-publish window while archived is marked missed.
        </Trans>
      </ConfirmChange>
    </>
  );
}

/** Archive, or Restore when archived: one control for the clients list and the workspace settings. */
export function ArchiveControl({ workspace, noteId }: { workspace: Workspace } & Note) {
  if (workspace.organization_type === "personal") return null;
  return workspace.archived_at ? (
    <RestoreButton workspace={workspace} noteId={noteId} />
  ) : (
    <ArchiveButton workspace={workspace} noteId={noteId} />
  );
}

// The archive banner and the deletion banner are one height on a phone, and the placeholder that stands before it is known
// which of the two applies is that height too, so the page below does not move when the answer arrives.
export const BANNER_ROOM = "min-h-44 md:min-h-32";

export function ArchivedBanner() {
  const { ws } = useParams();
  const data = useShellData();
  const current = "error" in data ? undefined : data.workspaces.find((workspace) => workspace.id === ws);
  if (!current?.archived_at) return null;
  return (
    <section
      data-testid="archived-banner"
      className={`flex flex-col items-start gap-3 rounded-md border border-border bg-surface p-4 ${BANNER_ROOM}`}
    >
      <p>
        <Trans id="archive.banner">
          <DirText>{current.name}</DirText> is archived. It is read-only and nothing in it is published.
        </Trans>
      </p>
      <RestoreButton workspace={current} />
    </section>
  );
}
