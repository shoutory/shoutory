import { Trans, useLingui } from "@lingui/react/macro";
import { useRef, useState } from "react";
import { FileTrigger } from "react-aria-components";
import { request } from "../../http/client";
import { useChange } from "../../settings/member-actions";
import { Button } from "../../ui/button";
import { ErrorPanel } from "../../ui/error-panel";
import type { Channel } from "../channels/channel-facts";
import { HelpPanel } from "./help-panel";
import { FILE_WORDS, type FileFailure, failureOf } from "./import-copy";
import {
  fileNameOf,
  IMPORT_TIMEOUT_MS,
  jobSchema,
  LINK,
  MAX_FILE_BYTES,
  type Stage,
  stagedSchema,
  stageOfJob,
  validatedSchema,
} from "./import-data";

const validateOf = async (base: string, job: string): Promise<Stage> => ({
  step: "review",
  job: await request(validatedSchema, `${base}/${job}/validate`, {
    method: "POST",
    timeoutMs: IMPORT_TIMEOUT_MS,
  }),
});

// An earlier job goes on from where it stopped: a checked one to its review, an interrupted one to the same review
// where Import resumes it, a finished one to its result.
async function earlierStage(base: string, job: string): Promise<Stage> {
  const found = await request(jobSchema, `${base}/${job}`);
  return stageOfJob(found) ?? (await validateOf(base, job));
}

const before = (reason: string): FileFailure => ({ reason, earlier: undefined, columns: [], expected: [] });

// The file is sent whole and read once by the server; its first answer is every row, checked against the workspace.
// The same action opens the job of an earlier upload of the same file, so one failure is on screen at a time.
function useUpload(base: string, onStage: (stage: Stage) => void) {
  const chosen = useRef<File | null>(null);
  const earlier = useRef<string | null>(null);
  const [early, setEarly] = useState<FileFailure | null>(null);
  const upload = useChange(async () => {
    const file = chosen.current;
    if (earlier.current) {
      onStage(await earlierStage(base, earlier.current));
      return;
    }
    if (!file) return;
    const name = encodeURIComponent(fileNameOf(file.name));
    const staged = await request(stagedSchema, `${base}?file_name=${name}`, {
      method: "PUT",
      body: file,
      timeoutMs: IMPORT_TIMEOUT_MS,
    });
    onStage(await validateOf(base, staged.id));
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
  return { upload, early, choose, open };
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

function Chooser({
  upload,
  choose,
}: {
  upload: ReturnType<typeof useUpload>["upload"];
  choose: (files: FileList | null) => void;
}) {
  const { t } = useLingui();
  const offline = upload.online
    ? {}
    : { reason: t({ id: "auth.offline", message: "You are offline. This needs the server." }) };
  return (
    <div className="flex flex-wrap items-center gap-3">
      <FileTrigger acceptedFileTypes={[".csv", "text/csv"]} onSelect={choose}>
        <Button
          data-testid="import-choose"
          busy={upload.pending}
          aria-disabled={upload.pending || !upload.online}
          {...offline}
        >
          <Trans id="import.choose">Choose CSV file</Trans>
        </Button>
      </FileTrigger>
      <p role="status" data-testid="import-reading">
        {upload.pending ? <Trans id="import.reading">Reading and checking the file</Trans> : null}
      </p>
    </div>
  );
}

interface Props {
  workspace: string;
  canEdit: boolean;
  channels: readonly Channel[] | null | undefined;
  onStage: (stage: Stage) => void;
}

/** Step one: the template, the help, and the file. A viewer reads the help and the template and cannot upload. */
export function UploadStep({ workspace, canEdit, channels, onStage }: Props) {
  const base = `/api/v1/workspaces/${workspace}/imports`;
  const { upload, early, choose, open } = useUpload(base, onStage);
  const failure = early ?? (upload.failure ? failureOf(upload.failure) : null);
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
        <Chooser upload={upload} choose={choose} />
      ) : (
        <p data-testid="import-read-only" className="text-text-muted">
          <Trans id="import.read_only">Your role can read this page but cannot import posts.</Trans>
        </p>
      )}
      {failure ? <Failure failure={failure} onOpen={open} /> : null}
      <HelpPanel channels={channels} />
    </section>
  );
}
