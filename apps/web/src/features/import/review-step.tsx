import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useRef, useState } from "react";
import { ApiError, outcomeUnknown, request, uuidv7 } from "../../http/client";
import { formatNumber } from "../../i18n/i18n";
import { Button } from "../../ui/button";
import { useChange } from "../../ui/change-actions";
import { Choice, Choices } from "../../ui/choices";
import { ErrorPanel } from "../../ui/error-panel";
import { keepPlace } from "../../ui/keep-place";
import { useFormatPrefs } from "../../ui/localized";
import { Switch } from "../../ui/switch";
import { ErrorFileButton } from "./error-file";
import {
  type Committed,
  cancelledSchema,
  committedSchema,
  IMPORT_TIMEOUT_MS,
  type Job,
  jobSchema,
  type Mode,
  settledJob,
  startedSchema,
  type Validated,
} from "./import-data";
import { RowsTable } from "./rows-table";

// The import is sent with one key for this review, so pressing the button again after a lost answer continues the same
// import instead of starting another.
// The request only starts the posts, fifty rows at a time; the page asks the job until it is done.
function useCommit(
  base: string,
  job: string,
  mode: Mode,
  onCommitted: (result: Committed) => void,
  onFailure: (error: ApiError) => void,
) {
  const key = useRef(uuidv7());
  const mounted = useRef(true);
  const [seen, setSeen] = useState<Job | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const commit = useChange(async () => {
    await request(startedSchema, `${base}/${job}/commit`, {
      method: "POST",
      body: { mode },
      idempotencyKey: key.current,
      timeoutMs: IMPORT_TIMEOUT_MS,
    });
    const found = await settledJob(base, job, { onSeen: setSeen, alive: () => mounted.current });
    if (found?.state === "done") onCommitted(committedSchema.parse(found));
  }, onFailure);
  return { ...commit, seen };
}

function useCancel(
  base: string,
  job: string,
  onCancelled: (kept: number) => void,
  onFailure: (error: ApiError) => void,
) {
  return useChange(async () => {
    const answer = await request(cancelledSchema, `${base}/${job}`, { method: "DELETE" });
    onCancelled(answer.kept_media);
  }, onFailure);
}

type Behind = "fresh" | "reading" | "failed";

// The counts of the job, which come from the server and never from the screen's own sums. They are behind from an edit
// until the read after it answers, and stay marked so while that read fails.
function useCounts(base: string, first: Validated) {
  const [job, setJob] = useState<Validated>(first);
  const [behind, setBehind] = useState<Behind>("fresh");
  const recount = () => {
    setBehind("reading");
    void request(jobSchema, `${base}/${first.id}`).then(
      (now) => {
        const { id, state, total, valid, schedulable, invalid } = now;
        setJob({ id, state, total, valid, schedulable, invalid });
        setBehind("fresh");
      },
      (error: unknown) => {
        if (!(error instanceof ApiError)) throw error;
        setBehind("failed");
      },
    );
  };
  return { job, behind, recount };
}

// The line is on the page before it has anything to say, so that a screen reader hears it arrive.
function Stale({ behind, recount }: { behind: Behind; recount: () => void }) {
  return (
    <div role="status">
      {behind === "fresh" ? null : (
        <div ref={keepPlace} className="flex flex-wrap items-center gap-3" data-testid="import-counts-stale">
          <p>
            <Trans id="import.review.counts_stale">These counts are from before your last change.</Trans>
          </p>
          <Button data-testid="import-recount" busy={behind === "reading"} onPress={recount}>
            <Trans id="import.review.recount">Count again</Trans>
          </Button>
        </div>
      )}
    </div>
  );
}

function CancelFailure({ error }: { error: ApiError }) {
  const unknown = outcomeUnknown(error);
  return (
    <ErrorPanel
      focusOnMount
      error={error}
      what={
        unknown ? (
          <Trans id="import.cancel.unknown.what">We could not tell whether the import was cancelled</Trans>
        ) : (
          <Trans id="import.cancel.failed.what">The import was not cancelled</Trans>
        )
      }
    />
  );
}

function Counts({ job }: { job: Validated }) {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  const { valid, invalid, schedulable } = job;
  const validShown = formatNumber(valid, prefs);
  const invalidShown = formatNumber(invalid, prefs);
  const schedulableShown = formatNumber(schedulable, prefs);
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
      <p data-testid="import-schedulable-count">
        {t({
          id: "import.review.schedulable",
          message: plural(schedulable, {
            0: "No row can be scheduled; valid rows can be kept as drafts",
            one: "1 row can be scheduled",
            other: `${schedulableShown} rows can be scheduled`,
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

function Making({ seen, valid }: { seen: Job | null; valid: number }) {
  const prefs = useFormatPrefs();
  const [done, total] = [
    formatNumber((seen?.imported ?? 0) + (seen?.failed ?? 0), prefs),
    formatNumber(valid, prefs),
  ];
  return (
    <Trans id="import.importing">
      Importing: {done} of {total} rows done. You can leave this page; the import goes on.
    </Trans>
  );
}

function ModeChoice({ mode, onMode }: { mode: Mode; onMode: (mode: Mode) => void }) {
  return (
    <Choices
      label={<Trans id="import.mode.label">How the posts are made</Trans>}
      value={mode}
      onChange={(value) => onMode(value === "drafts" ? "drafts" : "schedule")}
    >
      <Choice value="schedule" testId="import-mode-schedule">
        <Trans id="import.mode.schedule">
          Schedule them. A row with no date takes the next free slot of its channels' queue.
        </Trans>
      </Choice>
      <Choice value="drafts" testId="import-mode-drafts">
        <Trans id="import.mode.drafts">Keep them as drafts with no time.</Trans>
      </Choice>
    </Choices>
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
        rank="primary"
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
        {commit.pending ? <Making seen={commit.seen} valid={valid} /> : null}
      </p>
    </div>
  );
}

interface Props {
  workspace: string;
  job: Validated;
  /** The job as the review last counted it, which edits may have changed since the file was first read. */
  onCommitted: (result: Committed, counted: Validated) => void;
  onCancelled: (kept: number) => void;
}

/** Step two: what each row came to, then the choice to import the valid rows or to cancel before anything is made. */
export function ReviewStep({ workspace, job: first, onCommitted, onCancelled }: Props) {
  const base = `/api/v1/workspaces/${workspace}/imports`;
  const [onlyInvalid, setOnlyInvalid] = useState(false);
  const [mode, setMode] = useState<Mode>("schedule");
  const { job, behind, recount } = useCounts(base, first);
  // A lost answer says nothing of what the server did, so the job is read again.
  const lost = (error: ApiError) => {
    if (outcomeUnknown(error)) recount();
  };
  const commit = useCommit(base, job.id, mode, (result) => onCommitted(result, job), lost);
  const cancel = useCancel(base, job.id, onCancelled, lost);
  return (
    <section className="flex flex-col gap-5" data-testid="import-review">
      <Counts job={job} />
      <Stale behind={behind} recount={recount} />
      <ModeChoice mode={mode} onMode={setMode} />
      {job.invalid === 0 ? null : (
        <div className="flex flex-wrap items-center gap-5">
          <Switch
            label={<Trans id="import.review.only_invalid">Show only rows with problems</Trans>}
            isSelected={onlyInvalid}
            onChange={setOnlyInvalid}
          />
          <ErrorFileButton workspace={workspace} job={job.id} />
        </div>
      )}
      <RowsTable
        key={String(onlyInvalid)}
        workspace={workspace}
        base={base}
        job={job.id}
        onlyInvalid={onlyInvalid}
        editable={job.state === "validated"}
        onEdited={recount}
      />
      <p className="text-text-muted" data-testid="import-link-note">
        <Trans id="import.review.link_note">
          A link in the link column stays as written, at the end of the text. A row that gets a slot shows it
          as proposed; write a date and time to choose your own.
        </Trans>
      </p>
      <p className="text-text-muted">
        <Trans id="import.review.undo">
          The posts are scheduled when they are made. To take one back, unschedule it from the calendar; there
          is no undo for the whole file.
        </Trans>
      </p>
      {commit.failure ? <Failure error={commit.failure} /> : null}
      {cancel.failure ? <CancelFailure error={cancel.failure} /> : null}
      <Actions valid={job.valid} started={job.state === "committing"} commit={commit} cancel={cancel} />
    </section>
  );
}
