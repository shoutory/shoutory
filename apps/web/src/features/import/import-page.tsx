import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { useMemo, useRef, useState } from "react";
import { Link, useParams } from "react-router";
import { z } from "zod";
import { useLoad } from "../../account/use-load";
import { requestPages } from "../../http/client";
import { formatNumber } from "../../i18n/i18n";
import { NotFoundPage } from "../../pages/system-pages";
import { isUnknownWorkspace, useCanEditPosts, useShellData } from "../../shell/shell-data";
import { Button } from "../../ui/button";
import { useFormatPrefs } from "../../ui/localized";
import { PageHead } from "../../ui/page-head";
import { type Channel, channelSchema } from "../channels/channel-facts";
import { ErrorFileButton } from "./error-file";
import { ChannelNames, type Committed, LINK, type Stage, type Validated } from "./import-data";
import { ReviewStep } from "./review-step";
import { UploadStep } from "./upload-step";

// Import posts from a CSV file in three steps: upload, review, import. A viewer reads the help and the template; a
// member with posts.edit uploads. Nothing is a post until the third step.
const channelList = z.array(channelSchema);

const STEPS = ["upload", "review", "done"] as const;

function Steps({ current }: { current: Stage["step"] }) {
  const names = {
    upload: <Trans id="import.step.upload">Upload</Trans>,
    review: <Trans id="import.step.review">Review</Trans>,
    done: <Trans id="import.step.import">Import</Trans>,
  };
  return (
    <ol className="flex flex-wrap gap-5" data-testid="import-steps">
      {STEPS.map((step, at) => (
        <li
          key={step}
          data-step={step}
          {...(step === current ? { "aria-current": "step" as const } : {})}
          className={step === current ? "font-medium" : "text-text-muted"}
        >
          {at + 1}. {names[step]}
        </li>
      ))}
    </ol>
  );
}

function Done({
  workspace,
  job,
  result,
  onAgain,
}: {
  workspace: string;
  job: Validated;
  result: Committed;
  onAgain: () => void;
}) {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  const { imported, failed, waiting } = result;
  const importedShown = formatNumber(imported, prefs);
  const scheduled = result.scheduled ?? imported;
  const scheduledShown = formatNumber(scheduled, prefs);
  const waitingShown = formatNumber(waiting, prefs);
  const skipped = job.invalid + failed;
  const skippedShown = formatNumber(skipped, prefs);
  return (
    <section className="flex flex-col gap-4" data-testid="import-done">
      <h2 className="font-heading text-xl" data-testid="import-imported">
        {result.mode === "drafts"
          ? t({
              id: "import.done.drafts",
              message: plural(imported, {
                0: "No draft was made",
                one: "1 draft was saved",
                other: `${importedShown} drafts were saved`,
              }),
            })
          : t({
              id: "import.done.imported",
              message: plural(scheduled, {
                0: "No post was scheduled",
                one: "1 post was scheduled",
                other: `${scheduledShown} posts were scheduled`,
              }),
            })}
      </h2>
      {waiting === 0 ? null : (
        <p data-testid="import-waiting">
          {t({
            id: "import.done.waiting",
            message: plural(waiting, {
              one: "1 post waits for approval",
              other: `${waitingShown} posts wait for approval`,
            }),
          })}
        </p>
      )}
      {skipped === 0 ? null : (
        <p data-testid="import-skipped">
          {t({
            id: "import.done.skipped",
            message: plural(skipped, {
              one: "1 row was skipped. Download the errors, fix them and upload the file again.",
              other: `${skippedShown} rows were skipped. Download the errors, fix them and upload the file again.`,
            }),
          })}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-5">
        {skipped === 0 ? null : <ErrorFileButton workspace={workspace} job={job.id} />}
        <Link className={LINK} to={`/w/${workspace}/calendar`} data-testid="import-calendar">
          <Trans id="import.done.calendar">Open the calendar</Trans>
        </Link>
        <Button data-testid="import-again" onPress={onAgain}>
          <Trans id="import.done.again">Import another file</Trans>
        </Button>
      </div>
    </section>
  );
}

const channelNames = (state: { status: string; data?: readonly Channel[] }): ReadonlyMap<string, string> =>
  new Map((state.data ?? []).map((one) => [one.id, one.nickname ?? one.display_name]));

function Wizard({ workspace }: { workspace: string }) {
  const canEdit = useCanEditPosts(workspace);
  const channels = useLoad(
    channelList,
    `/api/v1/workspaces/${workspace}/channels?limit=100`,
    0,
    requestPages,
  );
  const names = useMemo(() => channelNames(channels.state), [channels.state]);
  const [stage, setStage] = useState<Stage>({ step: "upload" });
  const heading = useRef<HTMLHeadingElement>(null);
  const go = (next: Stage) => {
    setStage(next);
    heading.current?.focus();
  };
  return (
    <section className="flex flex-col gap-6" data-testid="import-page">
      <PageHead ref={heading} tabIndex={-1} title={<Trans id="import.title">Import posts</Trans>} />
      <Steps current={stage.step} />
      {stage.step === "upload" ? (
        <UploadStep
          workspace={workspace}
          canEdit={canEdit}
          channels={
            channels.state.status === "loading"
              ? undefined
              : channels.state.status === "done"
                ? channels.state.data
                : null
          }
          onStage={go}
          kept={stage.kept}
        />
      ) : null}
      <ChannelNames value={names}>
        {stage.step === "review" ? (
          <ReviewStep
            workspace={workspace}
            job={stage.job}
            onCommitted={(result, counted) => go({ step: "done", job: counted, result })}
            onCancelled={(kept) => go({ step: "upload", kept })}
          />
        ) : null}
        {stage.step === "done" ? (
          <Done
            workspace={workspace}
            job={stage.job}
            result={stage.result}
            onAgain={() => go({ step: "upload" })}
          />
        ) : null}
      </ChannelNames>
    </section>
  );
}

export function ImportPage() {
  const { ws = "" } = useParams();
  const shell = useShellData();
  if (isUnknownWorkspace(shell, ws)) return <NotFoundPage />;
  return <Wizard workspace={ws} />;
}
