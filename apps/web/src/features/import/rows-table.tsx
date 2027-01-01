import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { type ReactNode, useEffect, useState } from "react";
import { readZone } from "../../account/prefs";
import { ApiError, request } from "../../http/client";
import { formatNumber } from "../../i18n/i18n";
import { Button } from "../../ui/button";
import { useChange } from "../../ui/change-actions";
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
    setPages(LOADING);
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
    <tr data-testid="import-row-edit" className="align-top">
      <td colSpan={5} className="flex flex-col gap-3 py-3">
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
      </td>
    </tr>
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

interface LineProps {
  workspace: string;
  base: string;
  job: string;
  row: ImportRow;
  /** A row can be edited while the job waits for review; a person who cannot edit posts sees no button. */
  editable: boolean;
  onSaved: (row: ImportRow, edited: Edited, cells: Cells) => void;
  onStale: () => void;
}

function RowLine({ workspace, base, job, row, editable, onSaved, onStale }: LineProps) {
  const problems = row.commit_error === null ? row.errors : [{ reason: row.commit_error, column: "" }];
  const [open, setOpen] = useState(false);
  const rowNo = row.row_no;
  const earlier = row.repeats_row;
  return (
    <>
      <tr data-testid="import-row" data-valid={row.valid} className="align-top *:py-2">
        <td className="pe-5">{row.row_no}</td>
        {/* The cell keeps the table's direction, so its text starts where its header does. */}
        <td className="min-w-40 pe-5">
          <When row={row} />
        </td>
        <td className="pe-5">
          <DirText>{row.raw.text}</DirText>
        </td>
        <td className="pe-5">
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
        </td>
        <td className="whitespace-nowrap">
          {editable && row.post_id === null ? (
            <Button data-testid="import-row-edit-open" onPress={() => setOpen(true)}>
              <Trans id="import.rows.edit">Edit row {rowNo}</Trans>
            </Button>
          ) : null}
        </td>
      </tr>
      {open ? (
        <RowEditor
          workspace={workspace}
          base={base}
          job={job}
          row={row}
          onSaved={onSaved}
          onClose={() => setOpen(false)}
          onStale={onStale}
        />
      ) : null}
    </>
  );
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
  if (pages.status === "failed" && pages.error) {
    return (
      <ErrorPanel
        focusOnMount
        error={pages.error}
        onRetry={retry}
        what={<Trans id="import.rows.failed.what">We could not load the rows</Trans>}
      />
    );
  }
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
        line={(row) => (
          <RowLine
            key={row.row_no}
            workspace={workspace}
            base={base}
            job={job}
            row={row}
            editable={editable}
            onSaved={saved}
            onStale={reload}
          />
        )}
      />
      <Shown count={pages.items.length} />
      {pages.next === null ? null : (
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

function RowsGrid({ items, line }: { items: readonly ImportRow[]; line: (row: ImportRow) => ReactNode }) {
  const { t } = useLingui();
  const label = t({ id: "import.rows.caption", message: "Rows of the file with their results" });
  return (
    // A scroll box is a tab stop, so a keyboard user can scroll a wide table.
    <section
      className="relative min-h-24 overflow-x-auto"
      aria-label={label}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: the labelled region must be reachable to scroll it
      tabIndex={0}
      data-testid="import-rows-scroll"
    >
      <table className="w-full text-start">
        <caption className="sr-only">{label}</caption>
        <thead>
          <tr>
            <th scope="col" className="pe-5 text-start">
              <Trans id="import.rows.col_row">Row</Trans>
            </th>
            <th scope="col" className="pe-5 text-start">
              <Trans id="import.rows.col_when">Date and time</Trans>
            </th>
            <th scope="col" className="pe-5 text-start">
              <Trans id="import.rows.col_text">Text</Trans>
            </th>
            <th scope="col" className="pe-5 text-start">
              <Trans id="import.rows.col_result">Result</Trans>
            </th>
            <th scope="col" className="text-start">
              <span className="sr-only">
                <Trans id="import.rows.col_actions">Actions</Trans>
              </span>
            </th>
          </tr>
        </thead>
        <tbody>{items.map(line)}</tbody>
      </table>
    </section>
  );
}
