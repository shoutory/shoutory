import { Trans, useLingui } from "@lingui/react/macro";
import { type ReactNode, useState } from "react";
import { z } from "zod";
import { readZone } from "../account/prefs";
import { useLoad } from "../account/use-load";
import { useStepUp } from "../auth/step-up";
import { keyedPost, requestPages } from "../http/client";
import { Button } from "../ui/button";
import { changeCopy, Listed, useChange } from "../ui/change-actions";
import { type Column, DataTable } from "../ui/data-table";
import { DirText } from "../ui/dir-text";
import { EmptyState } from "../ui/empty-state";
import { ErrorPanel } from "../ui/error-panel";
import { DATE_CELL, LocalizedDateTime, LocalizedNumber, useFormatPrefs } from "../ui/localized";
import { PageHead } from "../ui/page-head";
import { UNDER_DESK } from "../ui/use-media-query";
import { formatBytes } from "./figure-format";

export const workspacesSchema = z.array(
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
    channels: z.number(),
    stored_bytes: z.number(),
    published_30d: z.number(),
    last_published_at: z.string().nullable(),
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
        Deletion asked, purged after <LocalizedDateTime value={new Date(row.purge_due_at)} />
      </Trans>
    );
  if (row.archived_at !== null) return <Trans id="admin.workspaces.archived">Archived</Trans>;
  return <Trans id="admin.workspaces.active">Active</Trans>;
}

/** One of the figures that say how large a workspace is. */
const Size = ({ children }: { children: ReactNode }) => (
  <span data-size>
    <span data-value>{children}</span>
  </span>
);

function useSizeColumns(): Column<Row>[] {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  const size = (
    id: string,
    header: string,
    value: (row: Row) => ReactNode,
    none: (row: Row) => boolean,
  ): Column<Row> => ({
    id,
    header,
    cell: (row) => <Size>{value(row)}</Size>,
    leftOutOfCard: none,
    figure: true,
  });
  return [
    size(
      "channels",
      t({ id: "admin.workspaces.col_channels", message: "Channels" }),
      (row) => <LocalizedNumber value={row.channels} />,
      (row) => row.channels === 0,
    ),
    size(
      "stored",
      t({ id: "admin.workspaces.col_stored", message: "Stored" }),
      (row) => <DirText>{formatBytes(row.stored_bytes, prefs)}</DirText>,
      (row) => row.stored_bytes === 0,
    ),
    size(
      "published",
      t({ id: "admin.workspaces.col_published", message: "Published in 30 days" }),
      (row) => <LocalizedNumber value={row.published_30d} />,
      (row) => row.published_30d === 0,
    ),
    {
      ...size(
        "last",
        t({ id: "admin.workspaces.col_last", message: "Last published" }),
        (row) =>
          row.last_published_at === null ? (
            <Trans id="admin.workspaces.never_published">Nothing published yet</Trans>
          ) : (
            <LocalizedDateTime value={new Date(row.last_published_at)} timeZone={readZone()} />
          ),
        (row) => row.last_published_at === null,
      ),
      className: DATE_CELL,
      figure: false,
    },
  ];
}

function useWorkspaceColumns(now: number, refresh: () => void): Column<Row>[] {
  const { t } = useLingui();
  const sizes = useSizeColumns();
  return [
    {
      id: "name",
      header: t({ id: "admin.workspaces.col_name", message: "Workspace" }),
      rowHeader: true,
      cell: (row) => (
        <div className="max-w-80 break-words">
          <DirText>{row.name}</DirText>
        </div>
      ),
    },
    {
      id: "members",
      header: t({ id: "admin.workspaces.col_members", message: "Members" }),
      cell: (row) => <LocalizedNumber value={row.member_count} />,
      figure: true,
      leftOutOfCard: (row) => row.member_count === 0,
    },
    {
      id: "posts",
      header: t({ id: "admin.workspaces.col_posts", message: "Posts" }),
      cell: (row) => <LocalizedNumber value={row.post_count} />,
      figure: true,
      leftOutOfCard: (row) => row.post_count === 0,
    },
    ...sizes,
    {
      id: "state",
      header: t({ id: "admin.workspaces.col_state", message: "State" }),
      cell: (row) => <State row={row} kind={kindOf(row, now)} />,
    },
    {
      id: "action",
      header: t({ id: "admin.workspaces.col_action", message: "Action" }),
      cell: (row) => (kindOf(row, now) === "deleting" ? <Restore row={row} refresh={refresh} /> : null),
    },
  ];
}

function WorkspaceTable({ rows, refresh }: { rows: Row[]; refresh: () => void }) {
  const { t } = useLingui();
  // The clock is read once when the table appears.
  const [now] = useState(() => Date.now());
  const columns = useWorkspaceColumns(now, refresh);
  if (rows.length === 0)
    return <EmptyState kind="cleared" title={<Trans id="admin.workspaces.none">No workspaces</Trans>} />;
  return (
    // In the width of a tablet nine columns would break a date over many lines, so it has cards too.
    <DataTable
      label={t({ id: "admin.workspaces.title", message: "Workspaces" })}
      testId="workspaces-scroll"
      cardsAt={UNDER_DESK}
      rows={rows}
      rowId={(row) => row.workspace_id}
      rowProps={(row) => ({
        "data-testid": `workspace-${row.workspace_id}`,
        "data-state": kindOf(row, now),
      })}
      columns={columns}
    />
  );
}

export function WorkspacesPage() {
  const load = useLoad(workspacesSchema, "/api/v1/admin/workspaces?limit=100", 0, requestPages);
  return (
    <>
      <PageHead title={<Trans id="admin.workspaces.title">Workspaces</Trans>} />
      <Listed state={load.state} reload={load.reload} shape="table">
        {(rows) => <WorkspaceTable rows={rows} refresh={load.refresh} />}
      </Listed>
    </>
  );
}
