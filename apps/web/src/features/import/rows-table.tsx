import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useState } from "react";
import { ApiError, request } from "../../http/client";
import { formatNumber } from "../../i18n/i18n";
import { Button } from "../../ui/button";
import { DirText } from "../../ui/dir-text";
import { ErrorPanel } from "../../ui/error-panel";
import { useFormatPrefs } from "../../ui/localized";
import { RowReason } from "./import-copy";
import { type ImportRow, rowsPageSchema } from "./import-data";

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
  return {
    pages,
    showMore: () => setCursor(pages.next),
    retry: () => {
      setPages((now) => ({ ...now, status: "loading", error: null }));
      setAttempt((now) => now + 1);
    },
  };
}

function RowLine({ row }: { row: ImportRow }) {
  const problems = row.commit_error === null ? row.errors : [{ reason: row.commit_error, column: "" }];
  return (
    <tr data-testid="import-row" data-valid={row.valid} className="align-top">
      <td className="pe-5" dir="ltr">
        {row.row_no}
      </td>
      <td className="pe-5" dir="ltr">
        {row.raw.local_date} {row.raw.local_time}
      </td>
      <td className="pe-5">
        <DirText>{row.raw.text}</DirText>
      </td>
      <td>
        {problems.length === 0 ? (
          <Trans id="import.rows.valid">Valid</Trans>
        ) : (
          <ul>
            {problems.map((problem) => (
              <li key={`${problem.column}-${problem.reason}`} data-testid="import-row-reason">
                <RowReason reason={problem.reason} form={"form" in problem ? problem.form : undefined} />
              </li>
            ))}
          </ul>
        )}
      </td>
    </tr>
  );
}

/** The rows of the file with what is wrong with each; the filter keeps only the rows with a problem. */
export function RowsTable({ base, job, onlyInvalid }: { base: string; job: string; onlyInvalid: boolean }) {
  const { pages, showMore, retry } = useRowPages(base, job, onlyInvalid);
  if (pages.status === "failed" && pages.error) {
    return (
      <ErrorPanel
        focusOnMount
        error={pages.error}
        onRetry={retry}
        what={<Trans id="import.rows.failed.what">We could not load the rows</Trans>}
        meaning={<Trans id="import.rows.failed.meaning">Nothing was changed. Try again.</Trans>}
      />
    );
  }
  return (
    <div className="flex flex-col gap-3" data-testid="import-rows" aria-busy={pages.status === "loading"}>
      <RowsGrid items={pages.items} />
      <Shown count={pages.items.length} />
      {pages.next === null ? null : (
        <div>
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

function RowsGrid({ items }: { items: readonly ImportRow[] }) {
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
            <th scope="col" className="text-start">
              <Trans id="import.rows.col_result">Result</Trans>
            </th>
          </tr>
        </thead>
        <tbody>
          {items.map((row) => (
            <RowLine key={row.row_no} row={row} />
          ))}
        </tbody>
      </table>
    </section>
  );
}
