import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { Button } from "../../../ui/button";
import { isolate } from "../../../ui/dir-text";
import { EmptyState } from "../../../ui/empty-state";
import { ErrorPanel } from "../../../ui/error-panel";
import { keepPlace } from "../../../ui/keep-place";
import { LoadingStatus } from "../../../ui/loading-status";
import { Select } from "../../../ui/select";
import { DeveloperGate } from "../developer-gate";
import {
  type CallRow,
  type Filters,
  type LogState,
  NO_FILTERS,
  STATUS_CLASSES,
  useRequestLog,
} from "./request-log-data";
import { kindWords, RequestRow } from "./request-row";
import { type Caller, useCallers } from "./use-callers";

const ANY = "any";
const chosen = (value: string) => (value === ANY ? "" : value);

function useFilterOptions(callers: readonly Caller[]) {
  const { t, i18n } = useLingui();
  const classes: Record<(typeof STATUS_CLASSES)[number], string> = {
    success: t({ id: "request_log.status.success", message: "Succeeded" }),
    "4xx": t({ id: "request_log.status.client", message: "Client errors (4xx)" }),
    "5xx": t({ id: "request_log.status.server", message: "Server errors (5xx)" }),
  };
  // Two removed ones have no name to tell them apart, so the end of the id does.
  const label = (who: Caller) => {
    const named = `${i18n._(kindWords(who))}: ${isolate(who.name ?? who.id.slice(-8))}`;
    return who.member ? `${named} (${isolate(who.member)})` : named;
  };
  return {
    principals: [
      { value: ANY, label: t({ id: "request_log.filter.principal_any", message: "All keys and apps" }) },
      ...callers.map((who) => ({ value: who.id, label: label(who) })),
    ],
    statuses: [
      { value: ANY, label: t({ id: "request_log.filter.status_any", message: "Any result" }) },
      ...STATUS_CLASSES.map((value) => ({ value, label: classes[value] })),
    ],
  };
}

function FilterBar({
  filters,
  callers,
  onChange,
}: {
  filters: Filters;
  callers: readonly Caller[];
  onChange: (next: Filters) => void;
}) {
  const { t } = useLingui();
  const options = useFilterOptions(callers);
  return (
    <form
      aria-label={t({ id: "request_log.filters", message: "Filter the calls" })}
      className="flex flex-wrap items-end gap-3"
      onSubmit={(event) => event.preventDefault()}
    >
      <Select
        testId="request-filter-principal"
        label={t({ id: "request_log.filter.principal", message: "Key or app" })}
        value={filters.principal || ANY}
        onChange={(value) => onChange({ ...filters, principal: chosen(value) })}
        options={options.principals}
      />
      <Select
        testId="request-filter-status"
        label={t({ id: "request_log.filter.status", message: "Result" })}
        value={filters.status || ANY}
        onChange={(value) => onChange({ ...filters, status: chosen(value) })}
        options={options.statuses}
      />
    </form>
  );
}

function Table({ rows }: { rows: readonly CallRow[] }) {
  const { t } = useLingui();
  const name = t({ id: "request_log.table", message: "Calls" });
  const columns = [
    <Trans key="when" id="request_log.col.when">
      When
    </Trans>,
    <Trans key="who" id="request_log.col.who">
      Who
    </Trans>,
    <Trans key="what" id="request_log.col.call">
      Call
    </Trans>,
    <Trans key="status" id="request_log.col.status">
      Status
    </Trans>,
    <Trans key="took" id="request_log.col.duration">
      Time taken
    </Trans>,
    <Trans key="id" id="request_log.col.request">
      Request id
    </Trans>,
  ];
  return (
    // A wide table scrolls inside its own named region, which the keyboard can reach and scroll.
    <section
      aria-label={name}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroll region has to take focus to be scrolled by keyboard.
      tabIndex={0}
      className="relative overflow-x-auto outline-offset-2 focus-visible:outline-2 focus-visible:outline-focus"
      data-testid="request-log-scroll"
    >
      <table className="w-full text-start" aria-label={name}>
        <thead>
          <tr className="text-sm">
            {columns.map((column) => (
              <th key={column.key} scope="col" className="p-2 text-start">
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <RequestRow key={row.request_id} row={row} />
          ))}
        </tbody>
      </table>
    </section>
  );
}

function Empty({ filtered, onClear }: { filtered: boolean; onClear: () => void }) {
  return filtered ? (
    <EmptyState
      kind="filtered-out"
      onClearFilters={onClear}
      title={<Trans id="request_log.no_match">No calls match</Trans>}
    />
  ) : (
    <EmptyState kind="first-use" title={<Trans id="request_log.empty_title">No calls yet</Trans>}>
      <Trans id="request_log.empty_body">Calls made with an API key or a connected app appear here.</Trans>
    </EmptyState>
  );
}

function More({
  state,
  onMore,
}: {
  state: Extract<LogState, { status: "ready" }>;
  onMore: () => Promise<void>;
}) {
  return (
    <>
      {state.more instanceof Error ? (
        <ErrorPanel
          error={state.more}
          what={<Trans id="request_log.more_failed.what">We could not load older calls</Trans>}
          meaning={<Trans id="request_log.more_failed.meaning">The ones above are still here.</Trans>}
          onRetry={() => void onMore()}
        />
      ) : null}
      {state.next === null ? null : (
        <div ref={keepPlace} className="contents">
          <Button data-testid="request-more" busy={state.more === "busy"} onPress={() => void onMore()}>
            <Trans id="request_log.more">Show more</Trans>
          </Button>
        </div>
      )}
    </>
  );
}

function Calls({ workspace }: { workspace: string }) {
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const { state, loadMore, retry } = useRequestLog(workspace, filters);
  const { callers, partial } = useCallers(workspace, state);
  const filtered = filters.principal !== "" || filters.status !== "";
  return (
    <div className="flex flex-col gap-4">
      <FilterBar filters={filters} callers={callers} onChange={setFilters} />
      {partial ? (
        <p role="status" data-testid="request-callers-partial" className="text-sm text-text-muted">
          <Trans id="request_log.callers_partial">
            Some keys or apps could not be listed, so the filter may not offer all of them.
          </Trans>
        </p>
      ) : null}
      {state.status === "loading" ? (
        <LoadingStatus
          shape="table"
          label={<Trans id="system.loading">Loading</Trans>}
          retry={retry}
          reserve="min-h-56"
        />
      ) : null}
      {state.status === "failed" ? (
        <ErrorPanel
          error={state.error}
          what={<Trans id="request_log.failed.what">We could not load the calls</Trans>}
          onRetry={retry}
        />
      ) : null}
      {state.status !== "ready" ? null : state.rows.length === 0 ? (
        <Empty filtered={filtered} onClear={() => setFilters(NO_FILTERS)} />
      ) : (
        <>
          <Table rows={state.rows} />
          <More state={state} onMore={loadMore} />
        </>
      )}
    </div>
  );
}

export function RequestLogPage() {
  const title = <Trans id="request_log.title">Request log</Trans>;
  return (
    <DeveloperGate
      title={title}
      refused={
        <Trans id="request_log.need_permission">
          You need the permission to manage developer tools to see the request log. Ask an owner or admin of
          this workspace.
        </Trans>
      }
    >
      {(workspace) => (
        <>
          <h1 className="font-heading text-2xl">{title}</h1>
          <p data-testid="request-intro" className="mb-4 max-w-prose text-text-muted">
            <Trans id="request_log.intro">
              Calls that API keys and connected apps made to this workspace, newest first.
            </Trans>
          </p>
          <Calls key={workspace} workspace={workspace} />
        </>
      )}
    </DeveloperGate>
  );
}
