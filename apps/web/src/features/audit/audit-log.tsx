import { Trans, useLingui } from "@lingui/react/macro";
import { AUDIT_ACTIONS } from "@shoutory/core/audit/actions";
import { useEffect, useState } from "react";
import { useShellData } from "../../shell/shell-data";
import { Button } from "../../ui/button";
import { DirText } from "../../ui/dir-text";
import { EmptyState } from "../../ui/empty-state";
import { ErrorPanel } from "../../ui/error-panel";
import { keepPlace } from "../../ui/keep-place";
import { LoadingStatus } from "../../ui/loading-status";
import { LocalizedDateTime } from "../../ui/localized";
import { Select } from "../../ui/select";
import { TextField } from "../../ui/text-field";
import { type AuditRow, type Filters, NO_FILTERS, useAuditLog } from "./audit-data";

const ANY_ACTION = "any";

const isFiltered = (filters: Filters) => filters.action !== "" || filters.from !== "" || filters.to !== "";

function FilterBar({ filters, onChange }: { filters: Filters; onChange: (next: Filters) => void }) {
  const { t } = useLingui();
  const touched = isFiltered(filters);
  return (
    <form
      aria-label={t({ id: "audit.filters", message: "Filter the audit log" })}
      className="flex flex-wrap items-end gap-3"
      onSubmit={(event) => event.preventDefault()}
    >
      <Select
        testId="audit-filter-action"
        label={t({ id: "audit.filter.action", message: "Action" })}
        value={filters.action === "" ? ANY_ACTION : filters.action}
        onChange={(action) => onChange({ ...filters, action: action === ANY_ACTION ? "" : action })}
        options={[
          { value: ANY_ACTION, label: t({ id: "audit.filter.action_any", message: "Any action" }) },
          ...AUDIT_ACTIONS.map((code) => ({ value: code, label: code })),
        ]}
      />
      <TextField
        testId="audit-filter-from"
        type="date"
        label={t({ id: "audit.filter.from", message: "From (UTC date)" })}
        value={filters.from}
        onChange={(from) => onChange({ ...filters, from })}
      />
      <TextField
        testId="audit-filter-to"
        type="date"
        label={t({ id: "audit.filter.to", message: "To (UTC date)" })}
        value={filters.to}
        onChange={(to) => onChange({ ...filters, to })}
      />
      {touched ? (
        <Button data-testid="audit-filter-clear" onPress={() => onChange(NO_FILTERS)}>
          <Trans id="audit.filter.clear">Clear filters</Trans>
        </Button>
      ) : null}
    </form>
  );
}

function Who({ row }: { row: AuditRow }) {
  if (row.actor_deleted) {
    return (
      <span data-testid="audit-actor-deleted">
        <Trans id="audit.actor.deleted">Deleted user</Trans>
      </span>
    );
  }
  return <span dir="auto">{row.actor_name ?? row.actor_ref}</span>;
}

// The workspace an entry of the organization log belongs to, by name; an entry with none is the organization's own.
function WorkspaceCell({ row, names }: { row: AuditRow; names: ReadonlyMap<string, string> }) {
  if (row.workspace_id === null || row.workspace_id === undefined) {
    return <Trans id="audit.workspace.organization">Organization</Trans>;
  }
  return <DirText>{names.get(row.workspace_id) ?? row.workspace_id}</DirText>;
}

// What the row carries beyond the table: the metadata the audit projection lets a reader see, key by key.
function Detail({ row }: { row: AuditRow }) {
  const entries = Object.entries(row.metadata);
  return (
    <dl data-testid="audit-row-detail" className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
      {entries.length === 0 ? (
        <Trans id="audit.detail.none">No further details</Trans>
      ) : (
        entries.map(([key, value]) => (
          <div key={key} className="contents">
            <dt className="font-mono" dir="ltr">
              {key}
            </dt>
            <dd className="font-mono" dir="ltr">
              {typeof value === "string" ? value : JSON.stringify(value)}
            </dd>
          </div>
        ))
      )}
    </dl>
  );
}

interface ColumnOptions {
  readonly names: ReadonlyMap<string, string> | undefined;
}

function Row({ row, columns }: { row: AuditRow; columns: ColumnOptions }) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  const span = columns.names === undefined ? 6 : 7;
  return (
    <>
      <tr data-testid="audit-row" className="border-b border-border align-top">
        <td className="p-2 whitespace-nowrap">
          <LocalizedDateTime value={new Date(row.at)} />
        </td>
        <td className="p-2">
          <Who row={row} />
        </td>
        {columns.names === undefined ? null : (
          <td className="p-2" data-testid="audit-row-workspace">
            <WorkspaceCell row={row} names={columns.names} />
          </td>
        )}
        <td className="p-2 font-mono text-sm" dir="ltr">
          {row.action}
        </td>
        <td className="p-2 font-mono text-sm" dir="ltr">
          {row.resource_kind} {row.resource_id}
        </td>
        <td className="p-2 font-mono text-sm" dir="ltr">
          {row.request_id ?? ""}
        </td>
        <td className="p-2">
          <Button
            data-testid="audit-row-toggle"
            aria-expanded={open}
            aria-label={t({ id: "audit.detail.toggle", message: "Details of this entry" })}
            onPress={() => setOpen(!open)}
          >
            {open ? "−" : "+"}
          </Button>
        </td>
      </tr>
      {open ? (
        <tr className="border-b border-border">
          <td colSpan={span} className="p-2">
            <Detail row={row} />
          </td>
        </tr>
      ) : null}
    </>
  );
}

function Table({ rows, columns }: { rows: readonly AuditRow[]; columns: ColumnOptions }) {
  const { t } = useLingui();
  return (
    // Positioned, so the screen-reader-only text of the details column stays inside the scroll region instead of
    // sitting at the table's far edge and widening the page.
    // Positioned, so the screen-reader-only text of the details column stays inside the scroll region instead of
    // sitting at the table's far edge and widening the page.
    <div className="relative overflow-x-auto" data-testid="audit-scroll">
      <table className="w-full text-start" aria-label={t({ id: "audit.table", message: "Audit log" })}>
        <thead>
          <tr className="text-start text-sm">
            <th scope="col" className="p-2 text-start">
              <Trans id="audit.col.when">When</Trans>
            </th>
            <th scope="col" className="p-2 text-start">
              <Trans id="audit.col.who">Who</Trans>
            </th>
            {columns.names === undefined ? null : (
              <th scope="col" className="p-2 text-start">
                <Trans id="audit.col.workspace">Workspace</Trans>
              </th>
            )}
            <th scope="col" className="p-2 text-start">
              <Trans id="audit.col.what">What</Trans>
            </th>
            <th scope="col" className="p-2 text-start">
              <Trans id="audit.col.target">Target</Trans>
            </th>
            <th scope="col" className="p-2 text-start">
              <Trans id="audit.col.request">Request</Trans>
            </th>
            <th scope="col" className="p-2 text-start">
              <span className="sr-only">
                <Trans id="audit.col.details">Details</Trans>
              </span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <Row key={row.id} row={row} columns={columns} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

// The names of the person's workspaces, for the column of the organization log.
function useWorkspaceNames(enabled: boolean): ReadonlyMap<string, string> | undefined {
  const shell = useShellData();
  if (!enabled) return undefined;
  const workspaces = "error" in shell ? [] : shell.workspaces;
  return new Map(workspaces.map((workspace) => [workspace.id, workspace.name]));
}

/** The log of one workspace or organization, with the filters above it and "show more" below, never a total. */
export function AuditLog({
  base,
  workspaceColumn = false,
  onRefused,
}: {
  base: string;
  workspaceColumn?: boolean;
  /** The server refused the read for want of a permission: the page is then a refusal, not a failed load. */
  onRefused: () => void;
}) {
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const { state, loadMore, retry } = useAuditLog(base, filters);
  const refused = state.status === "failed" && state.error.state === "forbidden";
  useEffect(() => {
    if (refused) onRefused();
  }, [refused, onRefused]);
  const names = useWorkspaceNames(workspaceColumn);
  const empty = state.status === "ready" && state.rows.length === 0;
  return (
    <section
      className="flex flex-col gap-4"
      data-testid="audit-log"
      data-state={empty ? "empty" : state.status}
    >
      <FilterBar filters={filters} onChange={setFilters} />
      {state.status === "loading" ? (
        <LoadingStatus
          shape="table"
          label={<Trans id="audit.loading">Loading the audit log</Trans>}
          retry={retry}
        />
      ) : null}
      {state.status === "failed" ? (
        <ErrorPanel
          what={<Trans id="audit.failed.what">We could not load the audit log</Trans>}
          error={state.error}
        />
      ) : null}
      {empty ? (
        <EmptyState
          kind={isFiltered(filters) ? "filtered-out" : "cleared"}
          onClearFilters={() => setFilters(NO_FILTERS)}
          title={<Trans id="audit.empty.title">No entries match</Trans>}
        >
          <Trans id="audit.empty.meaning">
            Entries older than the retention period are hidden by policy.
          </Trans>
        </EmptyState>
      ) : null}
      {state.status === "ready" && !empty ? <Table rows={state.rows} columns={{ names }} /> : null}
      {state.status === "ready" && state.next !== null ? (
        <div ref={keepPlace} className="contents">
          <Button data-testid="audit-more" busy={state.more === "busy"} onPress={loadMore}>
            <Trans id="audit.more">Show more</Trans>
          </Button>
        </div>
      ) : null}
      {state.status === "ready" && state.more === "failed" ? (
        <p role="alert" data-testid="audit-more-error">
          <Trans id="audit.more_failed">
            We could not load older entries. The ones above are still current.
          </Trans>
        </p>
      ) : null}
    </section>
  );
}
