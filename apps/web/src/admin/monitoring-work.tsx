import { Trans, useLingui } from "@lingui/react/macro";
import type { ReactNode } from "react";
import type { Monitoring } from "./monitoring-answer";
import { Ago, Count, Duration, type Fact, Facts, Missing, Section } from "./monitoring-figures";
import { useAge } from "./page-clock";
import { ProviderName } from "./provider-names";

type Queue = Monitoring["queue"];

function Worker({ worker }: { worker: Queue["worker"] }) {
  const age = useAge();
  if (worker === null) return <Missing />;
  const ago = worker.seen_at === null ? null : <Ago seconds={age(worker.seen_at)} />;
  if (ago === null) return <Trans id="admin.monitoring.worker_never">None has reported</Trans>;
  return worker.running ? (
    <Trans id="admin.monitoring.worker_running">Running, heard {ago}</Trans>
  ) : (
    <Trans id="admin.monitoring.worker_silent">Silent, last heard {ago}</Trans>
  );
}

function useStateNames(): Record<string, string> {
  const { t } = useLingui();
  return {
    pending: t({ id: "admin.monitoring.state.pending", message: "Waiting for its time" }),
    claimed: t({ id: "admin.monitoring.state.claimed", message: "Getting ready" }),
    processing: t({ id: "admin.monitoring.state.processing", message: "Preparing media" }),
    dispatching: t({ id: "admin.monitoring.state.dispatching", message: "Sending" }),
    provider_accepted: t({ id: "admin.monitoring.state.accepted", message: "Accepted, finishing" }),
    retry_wait: t({ id: "admin.monitoring.state.retry_wait", message: "Will retry" }),
    paused: t({ id: "admin.monitoring.state.paused", message: "Paused" }),
    blocked_reconnect: t({ id: "admin.monitoring.state.blocked", message: "Waiting for a reconnect" }),
    unknown_external_state: t({ id: "admin.monitoring.state.unknown", message: "Checking" }),
    reconciling: t({ id: "admin.monitoring.state.reconciling", message: "Checking now" }),
    needs_human: t({ id: "admin.monitoring.state.needs_human", message: "Needs a person" }),
    unverified: t({ id: "admin.monitoring.state.unverified", message: "Could not be confirmed" }),
  };
}

function OpenStates({ states }: { states: Queue["open_states"] }) {
  const names = useStateNames();
  if (states === null) return <Missing />;
  const open = states.filter((one) => one.total > 0);
  if (open.length === 0) return <Trans id="admin.monitoring.none_open">No publish is under way.</Trans>;
  return (
    <ul className="flex flex-wrap gap-x-5 gap-y-1 text-sm">
      {open.map((one) => (
        <li key={one.state}>
          {names[one.state] ?? <code dir="ltr">{one.state}</code>}: <Count value={one.total} />
        </li>
      ))}
    </ul>
  );
}

function queueFacts(queue: Queue): Fact[] {
  return [
    [
      "worker",
      <Trans key="w" id="admin.monitoring.worker">
        Worker
      </Trans>,
      <Worker key="w" worker={queue.worker} />,
    ],
    [
      "job_lag",
      <Trans key="j" id="admin.monitoring.job_lag">
        Job queue lag
      </Trans>,
      queue.jobs_installed === false ? (
        <Trans key="j" id="admin.monitoring.jobs_missing">
          Not available: the job queue is not installed
        </Trans>
      ) : (
        <Duration key="j" seconds={queue.job_lag_seconds} />
      ),
    ],
    [
      "outbox",
      <Trans key="o" id="admin.monitoring.outbox_lag">
        Event outbox lag
      </Trans>,
      <Duration key="o" seconds={queue.outbox_lag_seconds} />,
    ],
    [
      "waiting",
      <Trans key="q" id="admin.monitoring.jobs_waiting">
        Jobs waiting
      </Trans>,
      <Count key="q" value={queue.jobs_waiting} />,
    ],
    [
      "overdue",
      <Trans key="d" id="admin.monitoring.overdue">
        Oldest overdue post
      </Trans>,
      queue.overdue_oldest_seconds === 0 ? (
        <Trans key="d" id="admin.monitoring.overdue_none">
          None
        </Trans>
      ) : (
        <Duration key="d" seconds={queue.overdue_oldest_seconds} />
      ),
    ],
    [
      "stuck",
      <Trans key="s" id="admin.monitoring.stuck">
        Stalled publishes
      </Trans>,
      <Count key="s" value={queue.stuck} />,
    ],
    [
      "backlog",
      <Trans key="b" id="admin.monitoring.reconcile_backlog">
        Unclear publishes to check
      </Trans>,
      <Count key="b" value={queue.reconcile_backlog} />,
    ],
    [
      "late",
      <Trans key="l" id="admin.monitoring.reconcile_overdue">
        Checks overdue
      </Trans>,
      <Count key="l" value={queue.reconcile_overdue} />,
    ],
  ];
}

export function QueueSection({ queue }: { queue: Queue }) {
  return (
    <Section id="queue" title={<Trans id="admin.monitoring.queue">Queue</Trans>} asOf={queue.as_of}>
      <Facts items={queueFacts(queue)} />
      <div className="flex flex-wrap items-baseline gap-x-5 gap-y-1">
        <h3 className="font-medium">
          <Trans id="admin.monitoring.open">Publishes under way</Trans>
        </h3>
        <OpenStates states={queue.open_states} />
      </div>
    </Section>
  );
}

type Waits = Monitoring["work"]["mail"];

function Waiting({ waits }: { waits: Waits }) {
  if (waits === null) return <Missing />;
  const waiting = <Count value={waits.waiting} />;
  const failed = <Count value={waits.failed} />;
  return (
    <Trans id="admin.monitoring.waiting_failed">
      {waiting} waiting, {failed} failed in 24 hours
    </Trans>
  );
}

function Reconnect({ channels }: { channels: Monitoring["work"]["channels_to_reconnect"] }): ReactNode {
  if (channels === null) return <Missing />;
  if (channels.length === 0) return <Count value={0} />;
  return channels.map((one) => (
    <span key={one.provider_id} className="block">
      <ProviderName id={one.provider_id} />: <Count value={one.total} />
    </span>
  ));
}

export function WorkSection({ work }: { work: Monitoring["work"] }) {
  const items: Fact[] = [
    [
      "mail",
      <Trans key="m" id="admin.monitoring.mail">
        Mail
      </Trans>,
      work.mail_set_up ? (
        <Waiting key="m" waits={work.mail} />
      ) : (
        <Trans key="m" id="admin.monitoring.mail_not_set_up">
          Mail is not set up
        </Trans>
      ),
    ],
    [
      "webhooks",
      <Trans key="w" id="admin.monitoring.webhooks">
        Webhooks
      </Trans>,
      <Waiting key="w" waits={work.webhooks} />,
    ],
    [
      "media",
      <Trans key="f" id="admin.monitoring.media">
        Media processing
      </Trans>,
      <Waiting key="f" waits={work.media} />,
    ],
    [
      "channels",
      <Trans key="c" id="admin.monitoring.reconnect">
        Channels to reconnect
      </Trans>,
      <Reconnect key="c" channels={work.channels_to_reconnect} />,
    ],
  ];
  return (
    <Section id="work" title={<Trans id="admin.monitoring.work">Other work</Trans>} asOf={work.as_of}>
      <Facts items={items} />
    </Section>
  );
}
