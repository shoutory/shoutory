import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { useRef, useState } from "react";
import { z } from "zod";
import { type ApiError, request, uuidv7 } from "../../http/client";
import { formatNumber } from "../../i18n/i18n";
import { useChange } from "../../settings/member-actions";
import { Button } from "../../ui/button";
import { ErrorPanel } from "../../ui/error-panel";
import { useFormatPrefs } from "../../ui/localized";
import { Switch } from "../../ui/switch";
import { type Committed, committedSchema, IMPORT_TIMEOUT_MS, LINK, type Validated } from "./import-data";
import { RowsTable } from "./rows-table";

// The import is sent with one key for this review, so pressing the button again after a lost answer continues the same
// import instead of starting another.
function useCommit(base: string, job: string, onCommitted: (result: Committed) => void) {
  const key = useRef(uuidv7());
  return useChange(async () => {
    onCommitted(
      await request(committedSchema, `${base}/${job}/commit`, {
        method: "POST",
        idempotencyKey: key.current,
        timeoutMs: IMPORT_TIMEOUT_MS,
      }),
    );
  });
}

function useCancel(base: string, job: string, onCancelled: () => void) {
  return useChange(async () => {
    await request(z.undefined(), `${base}/${job}`, { method: "DELETE", envelope: false });
    onCancelled();
  });
}

function Counts({ job }: { job: Validated }) {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  const { valid, invalid } = job;
  const validShown = formatNumber(valid, prefs);
  const invalidShown = formatNumber(invalid, prefs);
  return (
    <div className="flex flex-col gap-1" data-testid="import-counts">
      <p data-testid="import-valid-count" className="text-md font-medium">
        {t({
          id: "import.review.valid",
          message: plural(valid, {
            0: "No row is valid",
            one: "1 row is valid",
            other: `${validShown} rows are valid`,
          }),
        })}
      </p>
      <p data-testid="import-invalid-count">
        {t({
          id: "import.review.invalid",
          message: plural(invalid, {
            0: "No row has a problem",
            one: "1 row has a problem and is skipped",
            other: `${invalidShown} rows have problems and are skipped`,
          }),
        })}
      </p>
    </div>
  );
}

function ImportLabel({ valid }: { valid: number }) {
  const { t } = useLingui();
  const validShown = formatNumber(valid, useFormatPrefs());
  return (
    <>
      {t({
        id: "import.review.action",
        message: plural(valid, { one: "Import 1 valid row", other: `Import ${validShown} valid rows` }),
      })}
    </>
  );
}

function Failure({ error }: { error: ApiError }) {
  return (
    <ErrorPanel
      focusOnMount
      error={error}
      what={<Trans id="import.review.failed.what">The import did not finish</Trans>}
      meaning={
        <Trans id="import.review.failed.meaning">
          Rows made so far are kept. Press Import again to continue; no row is made twice.
        </Trans>
      }
    />
  );
}

function Actions({
  valid,
  started,
  commit,
  cancel,
}: {
  valid: number;
  /** An import that has begun can be continued but no longer cancelled. */
  started: boolean;
  commit: ReturnType<typeof useCommit>;
  cancel: ReturnType<typeof useCancel>;
}) {
  const { t } = useLingui();
  const working = commit.pending || cancel.pending;
  let reason: string | undefined;
  if (valid === 0) {
    reason = t({
      id: "import.review.none_valid",
      message: "No row is valid, so there is nothing to import.",
    });
  } else if (!commit.online) {
    reason = t({ id: "auth.offline", message: "You are offline. This needs the server." });
  }
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button
        data-testid="import-commit"
        busy={commit.pending}
        aria-disabled={working || reason !== undefined}
        {...(reason === undefined ? {} : { reason })}
        onPress={() => void commit.run()}
      >
        <ImportLabel valid={valid} />
      </Button>
      {started ? null : (
        <Button
          data-testid="import-cancel"
          busy={cancel.pending}
          aria-disabled={working || !cancel.online}
          onPress={() => void cancel.run()}
        >
          <Trans id="import.cancel">Cancel import</Trans>
        </Button>
      )}
      <p role="status" data-testid="import-working">
        {commit.pending ? <Trans id="import.importing">Importing. Do not close this page.</Trans> : null}
      </p>
    </div>
  );
}

interface Props {
  workspace: string;
  job: Validated;
  onCommitted: (result: Committed) => void;
  onCancelled: () => void;
}

/** Step two: what each row came to, then the choice to import the valid rows or to cancel before anything is made. */
export function ReviewStep({ workspace, job, onCommitted, onCancelled }: Props) {
  const base = `/api/v1/workspaces/${workspace}/imports`;
  const [onlyInvalid, setOnlyInvalid] = useState(false);
  const commit = useCommit(base, job.id, onCommitted);
  const cancel = useCancel(base, job.id, onCancelled);
  const failure = commit.failure ?? cancel.failure;
  return (
    <section className="flex flex-col gap-5" data-testid="import-review">
      <Counts job={job} />
      {job.invalid === 0 ? null : (
        <div className="flex flex-wrap items-center gap-5">
          <Switch
            label={<Trans id="import.review.only_invalid">Show only rows with problems</Trans>}
            isSelected={onlyInvalid}
            onChange={setOnlyInvalid}
          />
          <a className={LINK} href={`${base}/${job.id}/errors.csv`} download data-testid="import-errors">
            <Trans id="import.errors">Download errors</Trans>
          </a>
        </div>
      )}
      <RowsTable key={String(onlyInvalid)} base={base} job={job.id} onlyInvalid={onlyInvalid} />
      <p className="text-text-muted">
        <Trans id="import.review.undo">
          The posts are scheduled when they are made. To take one back, unschedule it from the calendar; there
          is no undo for the whole file.
        </Trans>
      </p>
      {failure ? <Failure error={failure} /> : null}
      <Actions valid={job.valid} started={job.state === "importing"} commit={commit} cancel={cancel} />
    </section>
  );
}
