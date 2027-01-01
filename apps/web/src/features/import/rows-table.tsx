import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { readZone } from "../../account/prefs";
import { ApiError, request } from "../../http/client";
import { formatNumber } from "../../i18n/i18n";
import { Button } from "../../ui/button";
import { useChange } from "../../ui/change-actions";
import { type Column, DataTable } from "../../ui/data-table";
import { DirText } from "../../ui/dir-text";
import { ErrorPanel } from "../../ui/error-panel";
import { keepPlace } from "../../ui/keep-place";
import { LocalizedDateTime, useFormatPrefs } from "../../ui/localized";
import { TextField } from "../../ui/text-field";
import { RowReason } from "./import-copy";
import { type Edited, editedSchema, type ImportRow, rowsPageSchema } from "./import-data";
import { RowFiles } from "./row-files";

const PAGE = 50;

interface Pages {
  status: "loading" | "done" | "failed";
  items: ImportRow[];
  next: number | null;
  error: ApiError | null;
}
const LOADING: Pages = { status: "loading", items: [], next: null, error: null };

// The rows of a job, a page at a time by cursor. The table is remounted when the filter changes, so it starts again.
function useRowPages(base: string, job: string, onlyInvalid: boolean) {
  const [pages, setPages] = useState<Pages>(LOADING);
  const [attempt, setAttempt] = useState(0);
  const [cursor, setCursor] = useState<number | null>(null);
  useEffect(() => {
    let current = true;
    void attempt;
    const query = new URLSearchParams({ limit: String(PAGE) });
    if (onlyInvalid) query.set("only", "invalid");
    if (cursor !== null) query.set("cursor", String(cursor));
    request(rowsPageSchema, `${base}/${job}/rows?${query}`).then(
      (page) =>
        current &&
        setPages((now) => ({
          status: "done",
          items: cursor === null ? page.items : [...now.items, ...page.items],
          next: page.next_cursor,
          error: null,
        })),
      (error: unknown) => {
        if (!(error instanceof ApiError)) throw error;
        if (current) setPages((now) => ({ ...now, status: "failed", error }));
      },
    );
    return () => {
      current = false;
    };
  }, [base, job, onlyInvalid, cursor, attempt]);
  const reload = () => {
    setCursor(null);
    // The rows stay until the new read answers.
    setPages((now) => ({ ...now, status: "loading", error: null }));
    setAttempt((now) => now + 1);
  };
  return {
    pages,
    showMore: () => setCursor(pages.next),
    retry: () => {
      setPages((now) => ({ ...now, status: "loading", error: null }));
      setAttempt((now) => now + 1);
    },
    reload,
    replace: (row: ImportRow) =>
      setPages((now) => ({ ...now, items: now.items.map((one) => (one.row_no === row.row_no ? row : one)) })),
  };
}

interface Cells {
  local_date: string;
  local_time: string;
  text: string;
  media_ids: string;
}

function SaveFailure({ error, stale, onStale }: { error: ApiError; stale: boolean; onStale: () => void }) {
  return (
    <ErrorPanel
      focusOnMount
      error={error}
      what={<Trans id="import.edit.failed.what">The row was not saved</Trans>}
      {...(stale ? { onRetry: onStale } : {})}
    />
  );
}

// A saved edit is checked again by the server against the workspace; its answer carries the new version, so a second
// edit made from a stale screen is refused instead of overwriting a newer one.
function RowEditor({
  workspace,
  base,
  job,
  row,
  onSaved,
  onClose,
  onStale,
}: {
  workspace: string;
  base: string;
  job: string;
  row: ImportRow;
  onSaved: (row: ImportRow, edited: Edited, cells: Cells) => void;
  onClose: () => void;
  onStale: () => void;
}) {
  const { t } = useLingui();
  const [cells, setCells] = useState<Cells>({
    local_date: row.raw.local_date,
    local_time: row.raw.local_time,
    text: row.raw.text,
    media_ids: row.raw.media_ids,
  });
  const save = useChange(async () => {
    const edited = await request(editedSchema, `${base}/${job}/rows/${row.row_no}`, {
      method: "PATCH",
      body: { cells },
      headers: { "If-Match": `"${row.version}"` },
    });
    onSaved(row, edited, cells);
    onClose();
  });
  const stale = save.failure?.status === 409 || save.failure?.status === 412;
  return (
    <div data-testid="import-row-edit" className="flex flex-col gap-3">
      <div className="flex flex-wrap gap-3">
        <TextField
          label={t({ id: "import.edit.date", message: "Date (YYYY-MM-DD)" })}
          testId="import-edit-date"
          ltr
          value={cells.local_date}
          onChange={(value) => setCells({ ...cells, local_date: value })}
        />
        <TextField
          label={t({ id: "import.edit.time", message: "Time (HH:MM)" })}
          testId="import-edit-time"
          ltr
          value={cells.local_time}
          onChange={(value) => setCells({ ...cells, local_time: value })}
        />
      </div>
      <TextField
        label={t({ id: "import.edit.text", message: "Text" })}
        testId="import-edit-text"
        value={cells.text}
        onChange={(value) => setCells({ ...cells, text: value })}
      />
      <RowFiles
        workspace={workspace}
        value={cells.media_ids}
        onChange={(value) => setCells({ ...cells, media_ids: value })}
      />
      {save.failure ? <SaveFailure error={save.failure} stale={stale} onStale={onStale} /> : null}
      <div className="flex flex-wrap gap-3">
        <Button
          rank="primary"
          data-testid="import-edit-save"
          busy={save.pending}
          aria-disabled={save.pending || !save.online}
          onPress={() => void save.run()}
        >
          <Trans id="import.edit.save">Save the row</Trans>
        </Button>
        <Button data-testid="import-edit-cancel" onPress={onClose}>
          <Trans id="import.edit.cancel">Cancel</Trans>
        </Button>
      </div>
    </div>
  );
}

// A row that wrote no date and time shows the slot the server proposed, so the person can see when it would go out.
function When({ row }: { row: ImportRow }) {
  const written = row.raw.local_date !== "" || row.raw.local_time !== "";
  if (written || row.slot_at === null) {
    return (
      <DirText dir="ltr">
        {/* A date breaks at its hyphens and before its time unless it is told not to. */}
        <span className="whitespace-nowrap">
          {row.raw.local_date} {row.raw.local_time}
        </span>
      </DirText>
    );
  }
  return (
    <span data-testid="import-row-proposed">
      <LocalizedDateTime value={new Date(row.slot_at)} timeZone={readZone()} />{" "}
      <span className="text-text-muted">
        <Trans id="import.rows.proposed">proposed</Trans>
      </span>
    </span>
  );
}

function RowResult({ row }: { row: ImportRow }) {
  const problems = row.commit_error === null ? row.errors : [{ reason: row.commit_error, column: "" }];
  const earlier = row.repeats_row;
  return (
    <>
      {problems.length === 0 ? (
        <>
          <Trans id="import.rows.valid">Valid</Trans>
          {row.slot_reason === null ? null : (
            <span className="block text-text-muted" data-testid="import-row-slot-reason">
              <RowReason issue={{ reason: row.slot_reason, column: "" }} />
            </span>
          )}
        </>
      ) : (
        <ul>
          {problems.map((problem) => (
            <li key={`${problem.column}-${problem.reason}`} data-testid="import-row-reason">
              <RowReason issue={problem} />
            </li>
          ))}
        </ul>
      )}
      {earlier === null ? null : (
        <span className="block text-text-muted" data-testid="import-repeat">
          <Trans id="import.rows.repeats">Same channels, time and text as row {earlier}</Trans>
        </span>
      )}
    </>
  );
}

/** A row can be edited while the job waits for review; a person who cannot edit posts sees no button. */
function useRowColumns(
  editable: boolean,
  onOpen: (rowNo: number, opener: Element) => void,
): Column<ImportRow>[] {
  const { t } = useLingui();
  return [
    { id: "row", header: t({ id: "import.rows.col_row", message: "Row" }), cell: (row) => row.row_no },
    {
      id: "when",
      header: t({ id: "import.rows.col_when", message: "Date and time" }),
      // The cell keeps the table's direction, so its text starts where its header does.
      className: "min-w-40",
      cell: (row) => <When row={row} />,
    },
    {
      id: "text",
      header: t({ id: "import.rows.col_text", message: "Text" }),
      cell: (row) => <DirText>{row.raw.text}</DirText>,
    },
    {
      id: "result",
      header: t({ id: "import.rows.col_result", message: "Result" }),
      cell: (row) => <RowResult row={row} />,
    },
    {
      id: "actions",
      header: t({ id: "import.rows.col_actions", message: "Actions" }),
      className: "whitespace-nowrap",
      cell: ({ row_no: rowNo, post_id }) =>
        editable && post_id === null ? (
          <Button data-testid="import-row-edit-open" onPress={(event) => onOpen(rowNo, event.target)}>
            <Trans id="import.rows.edit">Edit row {rowNo}</Trans>
          </Button>
        ) : null,
    },
  ];
}

interface TableProps {
  workspace: string;
  base: string;
  job: string;
  onlyInvalid: boolean;
  editable: boolean;
  /** A saved edit can change the counts of the job, so the screen asks for them again. */
  onEdited: () => void;
}

/** The rows of the file with what is wrong with each; the filter keeps only the rows with a problem. */
export function RowsTable({ workspace, base, job, onlyInvalid, editable, onEdited }: TableProps) {
  const { pages, showMore, retry, reload, replace } = useRowPages(base, job, onlyInvalid);
  const failure =
    pages.status === "failed" && pages.error ? (
      <ErrorPanel
        focusOnMount
        error={pages.error}
        onRetry={retry}
        what={<Trans id="import.rows.failed.what">We could not load the rows</Trans>}
      />
    ) : null;
  // A read that fails says so beside the rows already on screen, which it does not take away.
  if (failure && pages.items.length === 0) return failure;
  const saved = (row: ImportRow, edited: Edited, cells: Cells) => {
    replace({
      ...row,
      raw: { ...row.raw, ...cells },
      errors: edited.errors,
      valid: edited.valid,
      version: edited.version,
      slot_at: edited.slot_at,
      slot_reason: edited.slot_reason,
      // What the edit made of it is not in the answer; the mark comes back with the next read where it still holds.
      repeats_row: null,
    });
    onEdited();
  };
  return (
    <div className="flex flex-col gap-3" data-testid="import-rows" aria-busy={pages.status === "loading"}>
      <RowsGrid
        items={pages.items}
        editable={editable}
        editor={(row, close) => (
          <RowEditor
            workspace={workspace}
            base={base}
            job={job}
            row={row}
            onSaved={saved}
            onClose={close}
            onStale={reload}
          />
        )}
      />
      <Shown count={pages.items.length} />
      {failure}
      {pages.next === null || failure ? null : (
        <div ref={keepPlace}>
          <Button data-testid="import-more" onPress={showMore}>
            <Trans id="import.rows.more">Show more rows</Trans>
          </Button>
        </div>
      )}
    </div>
  );
}

// A polite line that says how many rows are on screen, so a person who asked for more hears that more arrived.
function Shown({ count }: { count: number }) {
  const { t } = useLingui();
  const shown = formatNumber(count, useFormatPrefs());
  return (
    <p role="status" aria-live="polite" className="text-sm text-text-muted" data-testid="import-shown">
      {count === 0
        ? null
        : t({
            id: "import.rows.shown",
            message: plural(count, { one: "1 row shown", other: `${shown} rows shown` }),
          })}
    </p>
  );
}

interface GridProps {
  items: readonly ImportRow[];
  editable: boolean;
  /** Draws the form that edits one row, which stays open under it until it is closed. */
  editor: (row: ImportRow, close: () => void) => ReactNode;
}

function RowsGrid({ items, editable, editor }: GridProps) {
  const { t } = useLingui();
  const [open, setOpen] = useState<ReadonlySet<number>>(new Set());
  const openers = useRef(new Map<number, Element>());
  // Focus goes back before the form leaves, so that it is never left on the page itself.
  const close = (rowNo: number) => {
    (openers.current.get(rowNo) as HTMLElement | undefined)?.focus();
    setOpen((now) => new Set([...now].filter((one) => one !== rowNo)));
  };
  const columns = useRowColumns(editable, (rowNo, opener) => {
    openers.current.set(rowNo, opener);
    setOpen((now) => new Set(now).add(rowNo));
  });
  return (
    <div className="min-h-24">
      <DataTable
        label={t({ id: "import.rows.caption", message: "Rows of the file with their results" })}
        testId="import-rows-scroll"
        rows={items}
        rowId={(row) => String(row.row_no)}
        rowProps={(row) => ({ "data-testid": "import-row", "data-valid": String(row.valid) })}
        columns={columns}
        detail={(row) => (open.has(row.row_no) ? editor(row, () => close(row.row_no)) : null)}
      />
    </div>
  );
}
