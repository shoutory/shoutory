import { Trans } from "@lingui/react/macro";
import { useCallback, useEffect, useRef } from "react";
import type { ZodType } from "zod";
import { readZone } from "../account/prefs";
import { useLoad } from "../account/use-load";
import { request } from "../http/client";
import { Listed } from "../settings/member-actions";
import { LocalizedDateTime } from "../ui/localized";
import { BACKGROUND_READ } from "./causes";
import { CopyDiagnostics } from "./copy-diagnostics";
import { type Monitoring, monitoringSchema } from "./monitoring-answer";
import { CausesSection } from "./monitoring-causes";
import { DatabasesSection } from "./monitoring-databases";
import { ReadAt } from "./monitoring-figures";
import { GrowSection } from "./monitoring-grow";
import { PublishingSection } from "./monitoring-publishing";
import { RequestsSection } from "./monitoring-requests";
import { ServersSection } from "./monitoring-servers";
import { QueueSection, WorkSection } from "./monitoring-work";
import { NoticeForm } from "./notice-form";
import { PageClock } from "./page-clock";
import { ProviderNames } from "./provider-names";

const READ_EVERY_MS = 30_000;

// Opening the page is the person's visit; the reads that follow are the page's own and keep no session alive.
function useVisitThenBackground() {
  const visited = useRef(false);
  return useCallback(<T,>(schema: ZodType<T>, path: string) => {
    const init = visited.current ? BACKGROUND_READ : {};
    visited.current = true;
    return request(schema, path, init);
  }, []);
}

function useMonitoring() {
  const read = useVisitThenBackground();
  const load = useLoad(monitoringSchema, "/api/v1/admin/monitoring", 0, read);
  const poll = useRef(load.poll);
  poll.current = load.poll;
  useEffect(() => {
    const timer = setInterval(() => poll.current(), READ_EVERY_MS);
    return () => clearInterval(timer);
  }, []);
  return load;
}

function Answer({ answer, missed, again }: { answer: Monitoring; missed: boolean; again: () => void }) {
  return (
    <PageClock serverNow={answer.now} receivedAt={answer.received_at}>
      <ReadAt at={answer.now} />
      <div role="status" className="empty:hidden">
        {missed ? (
          <p className="rounded-md border-s-4 border-attention bg-attention-bg px-4 py-3">
            <Trans id="admin.monitoring.refresh_failed">
              The last refresh did not work. What is below was read at{" "}
              <LocalizedDateTime value={new Date(answer.now)} timeZone={readZone()} />.
            </Trans>
          </p>
        ) : null}
      </div>
      <CausesSection causes={answer.causes} compose={answer.grow.compose} />
      <ServersSection copies={answer.copies} onGone={again} />
      <Columns answer={answer} />
      <GrowSection answer={answer} />
      <NoticeForm />
    </PageClock>
  );
}

// Side by side on a wide screen, so that a quiet install fits one screen; read down the first column and then the
// second, which is also the order on a narrow one.
function Columns({ answer }: { answer: Monitoring }) {
  return (
    <div className="grid items-start gap-5 xl:grid-cols-2">
      <div className="flex min-w-0 flex-col gap-5">
        <RequestsSection requests={answer.requests} />
        <PublishingSection publishing={answer.publishing} />
      </div>
      <div className="flex min-w-0 flex-col gap-5">
        <QueueSection queue={answer.queue} />
        <WorkSection work={answer.work} />
        <DatabasesSection databases={answer.databases} />
      </div>
    </div>
  );
}

export function MonitoringPage() {
  const { state, reload, poll, missed } = useMonitoring();
  return (
    <div className="flex max-w-[80rem] flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="font-heading text-2xl">
          <Trans id="admin.monitoring.title">Monitoring</Trans>
        </h1>
        {state.status === "done" ? <CopyDiagnostics answer={state.data} /> : null}
      </div>
      <ProviderNames>
        <Listed state={state} reload={reload} shape="table">
          {(answer) => <Answer answer={answer} missed={missed} again={poll} />}
        </Listed>
      </ProviderNames>
    </div>
  );
}
