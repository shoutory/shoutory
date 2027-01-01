import { Trans, useLingui } from "@lingui/react/macro";
import { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router";
import { useStepUp } from "../../auth/step-up";
import { ApiError } from "../../http/client";
import { Button } from "../../ui/button";
import { ErrorPanel } from "../../ui/error-panel";
import { keepPlace } from "../../ui/keep-place";
import { TextField } from "../../ui/text-field";
import { type ExportStatus, exportBase, listExports, readExport, requestExport } from "./audit-data";

const DAY_MS = 86_400_000;
const dayOf = (offset: number): string => new Date(Date.now() - offset * DAY_MS).toISOString().slice(0, 10);
const asFailure = (error: unknown): ApiError =>
  error instanceof ApiError ? error : new ApiError("invalid_response", 0, undefined, { cause: error });

const downloadHref = (ws: string, id: string) => `${exportBase(ws)}/${id}/download`;

function ExportState({ ws, status }: { ws: string; status: ExportStatus }) {
  if (status.state === "ready") {
    return (
      <a data-testid="audit-export-download" className="link-alone" href={downloadHref(ws, status.id)}>
        <Trans id="audit.export.download">Download the file (kept for 7 days)</Trans>
      </a>
    );
  }
  if (status.state === "failed") {
    return status.reason === "limit_reached" ? (
      <p role="alert">
        <Trans id="audit.export.too_large">
          The export is too large. Choose a shorter range and try again.
        </Trans>
      </p>
    ) : (
      <p role="alert">
        <Trans id="audit.export.failed">The export could not be made. Try again.</Trans>
      </p>
    );
  }
  if (status.state === "expired") {
    return (
      <p>
        <Trans id="audit.export.expired">The file has expired. Request a new export.</Trans>
      </p>
    );
  }
  return (
    <p role="status" aria-busy="true">
      <Trans id="audit.export.generating">Preparing the file</Trans>
    </p>
  );
}

const POLL_MS = 2_000;
const MAX_MISSES = 5;

// A status that cannot be read says nothing about the job: it is asked again, and after a run of misses the page says
// it cannot tell and offers to ask again. It is never shown as a failed export.
function useExportPolling(ws: string, status: ExportStatus | null, set: (next: ExportStatus) => void) {
  const [misses, setMisses] = useState(0);
  const running = status !== null && (status.state === "queued" || status.state === "generating");
  useEffect(() => {
    if (!running || misses >= MAX_MISSES) return;
    const timer = setTimeout(
      () =>
        readExport(ws, (status as ExportStatus).id).then(
          (next) => {
            setMisses(0);
            set(next);
          },
          () => setMisses((count) => count + 1),
        ),
      POLL_MS,
    );
    return () => clearTimeout(timer);
  }, [ws, set, status, running, misses]);
  return { unreachable: running && misses >= MAX_MISSES, checkAgain: () => setMisses(0) };
}

function ExportItem({ ws, item }: { ws: string; item: ExportStatus }) {
  return (
    <li data-testid="audit-export-item" className="flex flex-wrap gap-3">
      <span dir="ltr">
        {item.from} – {item.to}
      </span>
      {item.state === "ready" ? (
        <a className="link-alone" href={downloadHref(ws, item.id)}>
          <Trans id="audit.export.item.download">Download</Trans>
        </a>
      ) : (
        <ExportState ws={ws} status={item} />
      )}
    </li>
  );
}

type ListState =
  | { status: "loading" }
  | { status: "failed"; error: ApiError }
  | { status: "ready"; items: ExportStatus[]; next: string | null; more: "idle" | "busy" | "failed" };

// The exports of the workspace, newest first and a page at a time, so a ready file can be found again after the page
// was closed. A list that could not be read says so; it is never shown as no exports.
function ExportList({ ws, version }: { ws: string; version: number }) {
  const { t } = useLingui();
  const [state, setState] = useState<ListState>({ status: "loading" });
  // biome-ignore lint/correctness/useExhaustiveDependencies: `version` is the refresh counter.
  useEffect(() => {
    let live = true;
    listExports(ws, null).then(
      (page) =>
        live && setState({ status: "ready", items: page.data, next: page.meta.next_cursor, more: "idle" }),
      (error: unknown) => live && setState({ status: "failed", error: asFailure(error) }),
    );
    return () => {
      live = false;
    };
  }, [ws, version]);
  const loadMore = () => {
    if (state.status !== "ready" || state.next === null || state.more === "busy") return;
    const { items, next } = state;
    setState({ ...state, more: "busy" });
    listExports(ws, next).then(
      (page) =>
        setState({
          status: "ready",
          items: [...items, ...page.data],
          next: page.meta.next_cursor,
          more: "idle",
        }),
      () => setState({ status: "ready", items, next, more: "failed" }),
    );
  };
  if (state.status === "failed") {
    return (
      <div data-testid="audit-export-list-error">
        <ErrorPanel
          what={<Trans id="audit.export.list_failed.what">We could not list your exports</Trans>}
          error={state.error}
        />
      </div>
    );
  }
  const hasRows = state.status === "ready" && state.items.length > 0;
  return (
    // A box of one height whatever the list holds, so the sections below it do not move when the list arrives. It takes
    // the keyboard only while it has rows to scroll.
    <section
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region has to take the keyboard to be scrolled
      tabIndex={hasRows ? 0 : undefined}
      aria-label={t({ id: "audit.export.list_label", message: "Earlier exports" })}
      data-testid="audit-export-scroll"
      className="flex h-24 flex-col gap-2 overflow-y-auto"
    >
      {state.status === "ready" && hasRows ? <ExportRows ws={ws} state={state} loadMore={loadMore} /> : null}
      {state.status === "ready" && state.items.length === 0 ? (
        <p data-testid="audit-export-empty" className="text-text-muted">
          <Trans id="audit.export.empty">No exports yet.</Trans>
        </p>
      ) : null}
    </section>
  );
}

function ExportRows(props: {
  ws: string;
  state: Extract<ListState, { status: "ready" }>;
  loadMore: () => void;
}) {
  const { ws, state } = props;
  return (
    <>
      <ul data-testid="audit-export-list" className="flex flex-col gap-1">
        {state.items.map((item) => (
          <ExportItem key={item.id} ws={ws} item={item} />
        ))}
      </ul>
      {state.next !== null ? (
        <div ref={keepPlace} className="contents">
          <Button data-testid="audit-export-more" busy={state.more === "busy"} onPress={props.loadMore}>
            <Trans id="audit.export.more">Show older exports</Trans>
          </Button>
        </div>
      ) : null}
      {state.more === "failed" ? (
        <p role="alert">
          <Trans id="audit.export.more_failed">
            We could not load older exports. The ones above are current.
          </Trans>
        </p>
      ) : null}
    </>
  );
}

/** One export at a time; the request asks for a recent step-up and the file is downloaded as an attachment. */
export function ExportPanel({ ws }: { ws: string }) {
  const { t } = useLingui();
  const stepUp = useStepUp();
  const [params] = useSearchParams();
  const [range, setRange] = useState({ from: dayOf(30), to: dayOf(0) });
  const [status, setStatus] = useState<ExportStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<ApiError | null>(null);
  const [version, setVersion] = useState(0);
  const update = useCallback((next: ExportStatus) => {
    setStatus(next);
    setVersion((n) => n + 1);
  }, []);
  const { unreachable, checkAgain } = useExportPolling(ws, status, update);
  const start = () => {
    setBusy(true);
    setFailed(null);
    stepUp(() => requestExport(ws, range.from, range.to))
      .then(update, (error: unknown) => setFailed(asFailure(error)))
      .finally(() => setBusy(false));
  };
  return (
    <section className="flex flex-col gap-3" data-testid="audit-export">
      <h2 className="font-heading text-xl">
        <Trans id="audit.export.title">Export</Trans>
      </h2>
      {params.get("export") === "expired" ? (
        <p role="status" data-testid="audit-export-expired-link">
          <Trans id="audit.export.expired_link">
            The file you opened has expired. Request a new export below.
          </Trans>
        </p>
      ) : null}
      <div className="flex flex-col items-start gap-3 sm:flex-row sm:flex-wrap sm:items-end">
        <TextField
          type="date"
          label={t({ id: "audit.export.from", message: "From (UTC date)" })}
          value={range.from}
          onChange={(from) => setRange({ ...range, from })}
        />
        <TextField
          type="date"
          label={t({ id: "audit.export.to", message: "To (UTC date)" })}
          value={range.to}
          onChange={(to) => setRange({ ...range, to })}
        />
        <Button rank="primary" data-testid="audit-export-run" busy={busy} onPress={start}>
          <Trans id="audit.export.run">Export</Trans>
        </Button>
      </div>
      {failed ? (
        <ErrorPanel
          what={<Trans id="audit.export.failed.what">We could not start the export</Trans>}
          meaning={
            failed.code === "validation_failed" && !failed.details?.reason ? (
              <Trans id="audit.export.failed.meaning">An export covers at most 366 days.</Trans>
            ) : undefined
          }
          error={failed}
        />
      ) : null}
      {status ? <ExportState ws={ws} status={status} /> : null}
      {unreachable ? (
        <div
          role="status"
          data-testid="audit-export-unreachable"
          className="flex flex-wrap items-center gap-3"
        >
          <Trans id="audit.export.unreachable">We could not check the export. It may still be running.</Trans>
          <Button data-testid="audit-export-check" onPress={checkAgain}>
            <Trans id="audit.export.check">Check again</Trans>
          </Button>
        </div>
      ) : null}
      <ExportList ws={ws} version={version} />
    </section>
  );
}
