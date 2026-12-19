import { Trans } from "@lingui/react/macro";
import { errorsCsv } from "@shoutory/core/export/csv";
import type { Cells } from "@shoutory/core/import/columns";
import { useState } from "react";
import { ApiError, request } from "../../http/client";
import { Button } from "../../ui/button";
import { useRowWords } from "./import-copy";
import { type ImportRow, rowsPageSchema } from "./import-data";

const PAGE = 100;
// A file holds at most 500 rows, so the rows with problems fit in five pages; a sixth means something is wrong.
const MAX_PAGES = 6;
const REVOKE_AFTER_MS = 60_000;

/** Every row with a problem, page by page; `null` when the pages do not end. */
async function failedRows(base: string, job: string): Promise<ImportRow[] | null> {
  const rows: ImportRow[] = [];
  let cursor: number | null = null;
  for (let read = 0; read < MAX_PAGES; read++) {
    const query = new URLSearchParams({ limit: String(PAGE), only: "invalid" });
    if (cursor !== null) query.set("cursor", String(cursor));
    const page = await request(rowsPageSchema, `${base}/${job}/rows?${query}`);
    rows.push(...page.items);
    if (page.next_cursor === null) return rows;
    cursor = page.next_cursor;
  }
  return null;
}

function download(text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "shoutory-import-errors.csv";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), REVOKE_AFTER_MS);
}

type State = "idle" | "busy" | "failed";

/**
 * The file of the rows with problems, built here in the language of the screen: each row as it was written, with the
 * words the table shows in place of reason codes. Nothing is offered until every page of rows was read.
 */
export function ErrorFileButton({ workspace, job }: { workspace: string; job: string }) {
  const [state, setState] = useState<State>("idle");
  const say = useRowWords();
  const press = async () => {
    setState("busy");
    try {
      const rows = await failedRows(`/api/v1/workspaces/${workspace}/imports`, job);
      if (rows === null) {
        setState("failed");
        return;
      }
      download(
        errorsCsv(
          rows.map((row) => ({
            cells: row.raw as Cells,
            reasons:
              row.commit_error === null
                ? row.errors.map(say)
                : [say({ reason: row.commit_error, column: "text" })],
          })),
        ),
      );
      setState("idle");
    } catch (error) {
      setState("failed");
      if (!(error instanceof ApiError)) throw error;
    }
  };
  return (
    <>
      <Button
        data-testid="import-errors"
        busy={state === "busy"}
        aria-disabled={state === "busy"}
        onPress={press}
      >
        <Trans id="import.errors">Download errors</Trans>
      </Button>
      {state === "failed" ? (
        <p role="alert" data-testid="import-errors-failed">
          <Trans id="import.errors.failed">We could not read the rows, so no file was made. Try again.</Trans>
        </p>
      ) : null}
    </>
  );
}
