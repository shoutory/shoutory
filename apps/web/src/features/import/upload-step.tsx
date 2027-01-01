import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useRef, useState } from "react";
import { FileTrigger } from "react-aria-components";
import { request } from "../../http/client";
import { formatNumber } from "../../i18n/i18n";
import { Button } from "../../ui/button";
import { useChange } from "../../ui/change-actions";
import { ErrorPanel } from "../../ui/error-panel";
import { useFormatPrefs } from "../../ui/localized";
import type { Channel } from "../channels/channel-facts";
import { HelpPanel } from "./help-panel";
import { FILE_WORDS, type FileFailure, failureOf } from "./import-copy";
import {
  cancelledSchema,
  fileNameOf,
  IMPORT_TIMEOUT_MS,
  type Job,
  LINK,
  MAX_FILE_BYTES,
  type Stage,
  settledJob,
  stagedSchema,
  stageOfJob,
  startedSchema,
} from "./import-data";

interface Waiting {
  onSeen: (job: Job) => void;
  alive: () => boolean;
}

// The request only starts the work: the server fetches the links and checks the rows, and the page asks the job until
// it is checked.
async function validateOf(base: string, job: string, waiting: Waiting): Promise<Stage | null> {
  await request(startedSchema, `${base}/${job}/validate`, { method: "POST", timeoutMs: IMPORT_TIMEOUT_MS });
  const found = await settledJob(base, job, waiting);
  return found && (stageOfJob(found) ?? { step: "review", job: found });
}

// An earlier job goes on from where it stopped: a checked one to its review, one still being read to the wait, a
// finished one to its result. The answer is null when the person cancelled the job while it was waited for.
async function earlierStage(base: string, job: string, waiting: Waiting): Promise<Stage | null> {
  const found = await settledJob(base, job, waiting);
  return found && (stageOfJob(found) ?? (await validateOf(base, job, waiting)));
}

const before = (reason: string): FileFailure => ({ reason, earlier: undefined, columns: [], expected: [] });

// The file is sent whole and read once by the server; its first answer is every row, checked against the workspace.
// The same action opens the job of an earlier upload of the same file, so one failure is on screen at a time.
function useUpload(base: string, onStage: (stage: Stage) => void) {
  const chosen = useRef<File | null>(null);
  const earlier = useRef<string | null>(null);
  const mounted = useRef(true);
  const [early, setEarly] = useState<FileFailure | null>(null);
  const [seen, setSeen] = useState<Job | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const stopped = useRef(false);
  const waiting: Waiting = { onSeen: setSeen, alive: () => mounted.current && !stopped.current };
  const upload = useChange(async () => {
    stopped.current = false;
    const file = chosen.current;
    const next = await (async () => {
      if (earlier.current) return earlierStage(base, earlier.current, waiting);
      if (!file) return null;
      const name = encodeURIComponent(fileNameOf(file.name));
      const staged = await request(stagedSchema, `${base}?file_name=${name}`, {
        method: "PUT",
        body: file,
        timeoutMs: IMPORT_TIMEOUT_MS,
      });
      return validateOf(base, staged.id, waiting);
    })();
    if (next !== null) onStage(next);
  });
  // The files the job already fetched stay in the library; the page then says how many.
  const cancel = useChange(async () => {
    if (seen === null) return;
    const answer = await request(cancelledSchema, `${base}/${seen.id}`, { method: "DELETE" });
    stopped.current = true;
    onStage({ step: "upload", kept: answer.kept_media });
  });
  // The file dialog opens even from a button marked unavailable, so a pick made offline or while busy is refused here.
  const choose = (files: FileList | null) => {
    const file = files?.[0];
    if (!file || upload.pending) return;
    upload.reset();
    setEarly(null);
    if (!upload.online) return setEarly(before("offline"));
    if (file.size > MAX_FILE_BYTES) return setEarly(before("too_large"));
    chosen.current = file;
    earlier.current = null;
    void upload.run();
  };
  const open = (id: string) => {
    upload.reset();
    earlier.current = id;
    void upload.run();
  };
  return { upload, cancel, early, choose, open, seen };
}

function Failure({ failure, onOpen }: { failure: FileFailure; onOpen: (job: string) => void }) {
  const words = Object.hasOwn(FILE_WORDS, failure.reason) ? FILE_WORDS[failure.reason] : FILE_WORDS.failed;
  const named = failure.columns.join(", ");
  const expected = failure.expected.join(", ");
  const earlier = failure.earlier;
  return (
    <div className="flex flex-col gap-3" data-testid="import-failure" data-reason={failure.reason}>
      <ErrorPanel
        focusOnMount
        what={words?.what}
        meaning={words?.meaning}
        detail={
          <>
            {named === "" ? null : (
              <span className="block" data-testid="import-failure-columns">
                <Trans id="import.file.columns_named">Columns to fix: {named}</Trans>
              </span>
            )}
            {expected === "" ? null : (
              <span className="block" data-testid="import-failure-expected">
                <Trans id="import.file.columns_expected">Columns a file may hold: {expected}</Trans>
              </span>
            )}
          </>
        }
      />
      {earlier === undefined ? null : (
        <div>
          <Button data-testid="import-open-earlier" onPress={() => onOpen(earlier)}>
            <Trans id="import.file.open_earlier">Open the earlier import</Trans>
          </Button>
        </div>
      )}
    </div>
  );
}

function Reading({ job }: { job: Job | null }) {
  const prefs = useFormatPrefs();
  if (job?.state !== "fetching") return <Trans id="import.reading">Reading and checking the file</Trans>;
  const [done, total] = [formatNumber(job.fetched, prefs), formatNumber(job.total, prefs)];
  return (
    <Trans id="import.fetching">
      Fetching the files of the links: {done} of {total} rows done. You can leave this page; the import goes
      on.
    </Trans>
  );
}

function Kept({ count }: { count: number }) {
  const { t } = useLingui();
  const shown = formatNumber(count, useFormatPrefs());
  return (
    <p role="status" data-testid="import-kept">
      {t({
        id: "import.cancelled",
        message: plural(count, {
          0: "The import was cancelled.",
          one: "The import was cancelled. 1 file it fetched stays in your library.",
          other: `The import was cancelled. ${shown} files it fetched stay in your library.`,
        }),
      })}
    </p>
  );
}

function Chooser({
  upload,
  cancel,
  choose,
  seen,
}: {
  upload: ReturnType<typeof useUpload>["upload"];
  cancel: ReturnType<typeof useUpload>["cancel"];
  choose: (files: FileList | null) => void;
  seen: Job | null;
}) {
  const { t } = useLingui();
  const offline = upload.online
    ? {}
    : { reason: t({ id: "auth.offline", message: "You are offline. This needs the server." }) };
  return (
    <div className="flex flex-wrap items-center gap-3">
      <FileTrigger acceptedFileTypes={[".csv", "text/csv"]} onSelect={choose}>
        <Button
          rank="primary"
          data-testid="import-choose"
          busy={upload.pending}
          aria-disabled={upload.pending || !upload.online}
          {...offline}
        >
          <Trans id="import.choose">Choose CSV file</Trans>
        </Button>
      </FileTrigger>
      {upload.pending && seen !== null ? (
        <Button
          data-testid="import-cancel"
          busy={cancel.pending}
          aria-disabled={cancel.pending || !cancel.online}
          onPress={() => void cancel.run()}
        >
          <Trans id="import.cancel">Cancel import</Trans>
        </Button>
      ) : null}
      <p role="status" data-testid="import-reading">
        {upload.pending ? <Reading job={seen} /> : null}
      </p>
    </div>
  );
}

interface Props {
  workspace: string;
  canEdit: boolean;
  channels: readonly Channel[] | null | undefined;
  onStage: (stage: Stage) => void;
  /** How many fetched files a cancelled import left in the library, once one was cancelled. */
  kept: number | undefined;
}

/** Step one: the template, the help, and the file. A viewer reads the help and the template and cannot upload. */
export function UploadStep({ workspace, canEdit, channels, onStage, kept }: Props) {
  const base = `/api/v1/workspaces/${workspace}/imports`;
  const { upload, cancel, early, choose, open, seen } = useUpload(base, onStage);
  const refused = upload.failure ?? cancel.failure;
  const failure = early ?? (refused ? failureOf(refused) : null);
  return (
    <section className="flex flex-col gap-5" data-testid="import-upload">
      <p>
        <Trans id="import.upload.intro">
          Upload a CSV file of posts. Each row is checked before anything is created, and only valid rows are
          imported.
        </Trans>
      </p>
      <a className={LINK} href={`${base}/template.csv`} download data-testid="import-template">
        <Trans id="import.template">Download template</Trans>
      </a>
      {canEdit ? (
        <Chooser upload={upload} cancel={cancel} choose={choose} seen={seen} />
      ) : (
        <p data-testid="import-read-only" className="text-text-muted">
          <Trans id="import.read_only">Your role can read this page but cannot import posts.</Trans>
        </p>
      )}
      {kept === undefined ? null : <Kept count={kept} />}
      {failure ? <Failure failure={failure} onOpen={open} /> : null}
      <HelpPanel workspace={workspace} channels={channels} />
    </section>
  );
}
