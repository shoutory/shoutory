import { Trans, useLingui } from "@lingui/react/macro";
import { type ReactNode, useState } from "react";
import { z } from "zod";
import { readZone } from "../account/prefs";
import { useLoad } from "../account/use-load";
import { useStepUp } from "../auth/step-up";
import { keyedPost, requestPages } from "../http/client";
import { Button } from "../ui/button";
import { changeCopy, Listed, useChange } from "../ui/change-actions";
import { DirText } from "../ui/dir-text";
import { EmptyState } from "../ui/empty-state";
import { ErrorPanel } from "../ui/error-panel";
import { DATE_CELL, LocalizedDateTime, LocalizedNumber, useFormatPrefs } from "../ui/localized";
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

// On a phone or a tablet each row is a card, and each figure in it is named by the heading its column has on a wider
// screen: in the width of a tablet the columns would break a date over many lines.
interface CellProps {
  label: ReactNode;
  size?: boolean;
  date?: true;
  children: ReactNode;
}

function Cell({ label, size, date, children }: CellProps) {
  return (
    <td
      {...(size ? { "data-size": true } : {})}
      className={`py-1 pe-5 max-lg:flex max-lg:justify-between max-lg:gap-4 max-lg:pe-0 lg:py-2 ${date ? DATE_CELL : ""}`}
    >
      <span className="shrink-0 text-text-muted lg:hidden">{label}</span>
      <span data-value className="max-lg:text-end">
        {children}
      </span>
    </td>
  );
}

const Members = () => <Trans id="admin.workspaces.col_members">Members</Trans>;
const Posts = () => <Trans id="admin.workspaces.col_posts">Posts</Trans>;
const Channels = () => <Trans id="admin.workspaces.col_channels">Channels</Trans>;
const Stored = () => <Trans id="admin.workspaces.col_stored">Stored</Trans>;
const Published = () => <Trans id="admin.workspaces.col_published">Published in 30 days</Trans>;
const LastPublished = () => <Trans id="admin.workspaces.col_last">Last published</Trans>;
const StateHead = () => <Trans id="admin.workspaces.col_state">State</Trans>;

function Sizes({ row }: { row: Row }) {
  const prefs = useFormatPrefs();
  return (
    <>
      <Cell label={<Members />}>
        <LocalizedNumber value={row.member_count} />
      </Cell>
      <Cell label={<Posts />}>
        <LocalizedNumber value={row.post_count} />
      </Cell>
      <Cell label={<Channels />} size>
        <LocalizedNumber value={row.channels} />
      </Cell>
      <Cell label={<Stored />} size>
        <DirText>{formatBytes(row.stored_bytes, prefs)}</DirText>
      </Cell>
      <Cell label={<Published />} size>
        <LocalizedNumber value={row.published_30d} />
      </Cell>
      <Cell label={<LastPublished />} size date>
        {row.last_published_at === null ? (
          <Trans id="admin.workspaces.never_published">Nothing published yet</Trans>
        ) : (
          <LocalizedDateTime value={new Date(row.last_published_at)} timeZone={readZone()} />
        )}
      </Cell>
    </>
  );
}

function WorkspaceRow({ row, refresh }: { row: Row; refresh: () => void }) {
  // The clock is read once when the row appears.
  const [now] = useState(() => Date.now());
  const kind = kindOf(row, now);
  return (
    <tr
      data-testid={`workspace-${row.workspace_id}`}
      data-state={kind}
      className="max-lg:mb-3 max-lg:block max-lg:rounded-md max-lg:border max-lg:border-border max-lg:p-3"
    >
      <th scope="row" className="py-1 pe-5 text-start font-medium max-lg:block lg:py-2">
        <div className="max-w-80 break-words">
          <DirText>{row.name}</DirText>
        </div>
      </th>
      <Sizes row={row} />
      <Cell label={<StateHead />}>
        <State row={row} kind={kind} />
      </Cell>
      <td className="py-1 max-lg:block lg:py-2">
        {kind === "deleting" ? <Restore row={row} refresh={refresh} /> : null}
      </td>
    </tr>
  );
}

function WorkspaceHead() {
  const columns = [
    [
      "name",
      <Trans key="name" id="admin.workspaces.col_name">
        Workspace
      </Trans>,
    ],
    ["members", <Members key="members" />],
    ["posts", <Posts key="posts" />],
    ["channels", <Channels key="channels" />],
    ["stored", <Stored key="stored" />],
    ["published", <Published key="published" />],
    ["last", <LastPublished key="last" />],
    ["state", <StateHead key="state" />],
    [
      "action",
      <Trans key="action" id="admin.workspaces.col_action">
        Action
      </Trans>,
    ],
  ] as const;
  return (
    <thead className="max-lg:sr-only">
      <tr>
        {columns.map(([key, title]) => (
          <th key={key} scope="col" className="pe-5 text-start">
            {title}
          </th>
        ))}
      </tr>
    </thead>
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
      <table aria-label={label} className="w-full text-start max-lg:block">
        <WorkspaceHead />
        <tbody className="max-lg:block">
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
