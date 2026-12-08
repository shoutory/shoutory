import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { z } from "zod";
import { useLoad } from "../account/use-load";
import { useStepUp } from "../auth/step-up";
import { keyedPost, requestPages } from "../http/client";
import { changeCopy, Listed, useChange } from "../settings/member-actions";
import { Button } from "../ui/button";
import { DirText } from "../ui/dir-text";
import { EmptyState } from "../ui/empty-state";
import { ErrorPanel } from "../ui/error-panel";
import { LocalizedDateTime, LocalizedNumber } from "../ui/localized";

const workspacesSchema = z.array(
  z.object({
    workspace_id: z.string(),
    organization_id: z.string(),
    name: z.string(),
    member_count: z.number(),
    post_count: z.number(),
    deletion_requested_at: z.string().nullable(),
    purge_due_at: z.string().nullable(),
    archived_at: z.string().nullable(),
    held_by_operations: z.boolean().default(false),
  }),
);
type Row = z.infer<typeof workspacesSchema>[number];
const restored = z.object({ id: z.string() });

function Restore({ row, refresh }: { row: Row; refresh: () => void }) {
  const stepUp = useStepUp();
  const [post] = useState(keyedPost);
  const restore = useChange(async () => {
    await stepUp(() => post(restored, `/api/v1/admin/workspaces/${row.workspace_id}/restore`, undefined));
    refresh();
  });
  return (
    <div className="flex flex-col items-start gap-2">
      <Button
        data-testid={`restore-${row.workspace_id}`}
        busy={restore.pending}
        aria-disabled={restore.pending || !restore.online}
        onPress={() => void restore.run()}
      >
        <Trans id="admin.workspaces.restore">Restore</Trans>
        <span className="sr-only">
          {" "}
          <DirText>{row.name}</DirText>
        </span>
      </Button>
      {restore.failure ? (
        <ErrorPanel focusOnMount error={restore.failure} {...changeCopy(restore.failure)} />
      ) : null}
    </div>
  );
}

// A restore is possible only inside the 30 days; after them the workspace waits for its purge, or is held by operations.
const pastGrace = (row: Row, now: number) =>
  row.purge_due_at !== null && new Date(row.purge_due_at).getTime() <= now;
const kindOf = (row: Row, now: number) => {
  if (row.deletion_requested_at === null) return "kept";
  if (row.held_by_operations) return "held";
  return pastGrace(row, now) ? "due" : "deleting";
};

function State({ row, kind }: { row: Row; kind: string }) {
  if (kind === "held")
    return (
      <Trans id="admin.workspaces.held">
        Held by operations that have not ended; the purge waits for them
      </Trans>
    );
  if (kind === "due")
    return <Trans id="admin.workspaces.due">Past its 30 days; the next purge run removes it</Trans>;
  if (row.deletion_requested_at !== null && row.purge_due_at !== null)
    return (
      <Trans id="admin.workspaces.deleting">
        Deletion asked, purged after <LocalizedDateTime value={new Date(row.purge_due_at)} timeZone="UTC" />
      </Trans>
    );
  if (row.archived_at !== null) return <Trans id="admin.workspaces.archived">Archived</Trans>;
  return <Trans id="admin.workspaces.active">Active</Trans>;
}

function WorkspaceRow({ row, refresh }: { row: Row; refresh: () => void }) {
  // The clock is read once when the row appears.
  const [now] = useState(() => Date.now());
  const kind = kindOf(row, now);
  return (
    <tr data-testid={`workspace-${row.workspace_id}`} data-state={kind}>
      <td className="py-2 pe-5 wrap-anywhere">
        <DirText>{row.name}</DirText>
      </td>
      <td className="py-2 pe-5">
        <LocalizedNumber value={row.member_count} />
      </td>
      <td className="py-2 pe-5">
        <LocalizedNumber value={row.post_count} />
      </td>
      <td className="py-2 pe-5">
        <State row={row} kind={kind} />
      </td>
      <td className="py-2">{kind === "deleting" ? <Restore row={row} refresh={refresh} /> : null}</td>
    </tr>
  );
}

function WorkspaceTable({ rows, refresh }: { rows: Row[]; refresh: () => void }) {
  const { t } = useLingui();
  const label = t({ id: "admin.workspaces.title", message: "Workspaces" });
  if (rows.length === 0)
    return <EmptyState kind="cleared" title={<Trans id="admin.workspaces.none">No workspaces</Trans>} />;
  return (
    // biome-ignore lint/a11y/useSemanticElements: a region with a tab stop, so a keyboard can scroll a wide table
    <div
      role="region"
      aria-label={label}
      data-testid="workspaces-scroll"
      className="relative overflow-x-auto"
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroll container must be focusable to scroll by keyboard
      tabIndex={0}
    >
      <table aria-label={label} className="w-full text-start">
        <thead>
          <tr>
            <th className="pe-5 text-start">
              <Trans id="admin.workspaces.col_name">Workspace</Trans>
            </th>
            <th className="pe-5 text-start">
              <Trans id="admin.workspaces.col_members">Members</Trans>
            </th>
            <th className="pe-5 text-start">
              <Trans id="admin.workspaces.col_posts">Posts</Trans>
            </th>
            <th className="pe-5 text-start">
              <Trans id="admin.workspaces.col_state">State</Trans>
            </th>
            <th className="text-start">
              <Trans id="admin.workspaces.col_action">Action</Trans>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <WorkspaceRow key={row.workspace_id} row={row} refresh={refresh} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function WorkspacesPage() {
  const load = useLoad(workspacesSchema, "/api/v1/admin/workspaces?limit=100", 0, requestPages);
  return (
    <>
      <h1 className="font-heading text-2xl">
        <Trans id="admin.workspaces.title">Workspaces</Trans>
      </h1>
      <Listed state={load.state} reload={load.reload} shape="table">
        {(rows) => <WorkspaceTable rows={rows} refresh={load.refresh} />}
      </Listed>
    </>
  );
}
