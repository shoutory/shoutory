import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import type { ReactNode } from "react";
import { formatNumber } from "../i18n/i18n";
import { DirText, isolate } from "../ui/dir-text";
import { useFormatPrefs } from "../ui/localized";
import type { Cause } from "./causes";
import { useNameOf } from "./provider-names";

export interface CauseWords {
  readonly what: ReactNode;
  readonly step: ReactNode;
}

const command = (text: string) => <code dir="ltr">{text}</code>;
const storageCheck = command("docker compose run --rm shoutory storage check");
const maxConnections = command("max_connections");
const migrate = command("docker compose run --rm migrate");
const ensurePartitions = command("ensure_partitions");
const folder = <code dir="ltr">docker</code>;

// The commands are those of the shipped compose file: with another way of running the server, the guide is named.
const toolSteps = (compose: boolean): Record<string, ReactNode> => ({
  ledger_unreadable: compose ? (
    <Trans id="admin.monitoring.step.ledger_unreadable">
      Run {storageCheck} in the {folder} folder.
    </Trans>
  ) : (
    <Trans id="admin.monitoring.step.ledger_unreadable_guide">
      Run the storage check, as the guide says.
    </Trans>
  ),
  jobs_not_installed: compose ? (
    <Trans id="admin.monitoring.step.jobs_not_installed">
      Run {migrate} in the {folder} folder.
    </Trans>
  ) : (
    <Trans id="admin.monitoring.step.jobs_not_installed_guide">Run the migration, as the guide says.</Trans>
  ),
});

const readWorkerLog = <Trans id="admin.monitoring.step.worker_log">Read the worker's log.</Trans>;
const seeWorker = (
  <Trans id="admin.monitoring.step.see_worker">See that a worker runs, and read its log.</Trans>
);

// The causes that name how many publishes they are about.
function usePublishCounted(): (cause: Cause) => CauseWords | undefined {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  return ({ cause, count = 1 }) => {
    const shown = formatNumber(count, prefs);
    switch (cause) {
      case "stuck_operation":
        return {
          what: t({
            id: "admin.monitoring.cause.stuck_operation",
            message: plural(count, {
              one: `${shown} publish stopped part way and nothing took it over.`,
              other: `${shown} publishes stopped part way and nothing took them over.`,
            }),
          }),
          step: readWorkerLog,
        };
      case "reconcile_overdue":
        return {
          what: t({
            id: "admin.monitoring.cause.reconcile_overdue",
            message: plural(count, {
              one: `${shown} unclear publish is late for its check.`,
              other: `${shown} unclear publishes are late for their check.`,
            }),
          }),
          step: (
            <Trans id="admin.monitoring.step.reconcile_overdue">
              Read the worker's log, and see whether the network answers.
            </Trans>
          ),
        };
      default:
        return undefined;
    }
  };
}

// The causes that name how many servers or deletions they are about.
function useCounted(): (cause: Cause) => CauseWords | undefined {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  return ({ cause, count = 1 }) => {
    const shown = formatNumber(count, prefs);
    switch (cause) {
      case "copy_vanished":
        return {
          what: t({
            id: "admin.monitoring.cause.copy_vanished",
            message: plural(count, {
              one: `${shown} server stopped reporting without signing off.`,
              other: `${shown} servers stopped reporting without signing off.`,
            }),
          }),
          step: (
            <Trans id="admin.monitoring.step.copy_vanished">
              Read its log and whether it was killed for memory, then dismiss it under Servers.
            </Trans>
          ),
        };
      case "figures_old":
        return {
          what: t({
            id: "admin.monitoring.cause.figures_old",
            message: plural(count, {
              one: `${shown} server reports figures over two minutes old.`,
              other: `${shown} servers report figures over two minutes old.`,
            }),
          }),
          step: (
            <Trans id="admin.monitoring.step.figures_old">Read that server's log for a failed report.</Trans>
          ),
        };
      case "purge_overdue":
        return {
          what: t({
            id: "admin.monitoring.cause.purge_overdue",
            message: plural(count, {
              one: `${shown} deletion is over a day late.`,
              other: `${shown} deletions are over a day late.`,
            }),
          }),
          step: (
            <Trans id="admin.monitoring.step.purge_overdue">
              Read the worker's log. A post that may have gone out holds its deletion until a person settles
              it.
            </Trans>
          ),
        };
      default:
        return undefined;
    }
  };
}

const SERVER_CAUSES: Record<string, CauseWords> = {
  restored_copy: {
    what: (
      <Trans id="admin.monitoring.cause.restored_copy">
        This database is older than what the storage records: it is a restored copy.
      </Trans>
    ),
    step: (
      <Trans id="admin.monitoring.step.restored_copy">Finish the restore, as the backup guide says.</Trans>
    ),
  },
  ledger_unreadable: {
    what: (
      <Trans id="admin.monitoring.cause.ledger_unreadable">
        The storage that holds the restore records cannot be read.
      </Trans>
    ),
    step: null,
  },
  no_worker: {
    what: <Trans id="admin.monitoring.cause.no_worker">No worker was heard for 90 seconds.</Trans>,
    step: <Trans id="admin.monitoring.step.no_worker">Start the worker, or read its log.</Trans>,
  },
  storage_low: {
    what: <Trans id="admin.monitoring.cause.storage_low">Disk space is low.</Trans>,
    step: <Trans id="admin.monitoring.step.storage_low">Free or add disk space.</Trans>,
  },
  memory_high: {
    what: <Trans id="admin.monitoring.cause.memory_high">A server is short of memory.</Trans>,
    step: <Trans id="admin.monitoring.step.memory_high">Give the container more memory.</Trans>,
  },
  connections_high: {
    what: (
      <Trans id="admin.monitoring.cause.connections_high">
        80% or more of the database connections are in use.
      </Trans>
    ),
    step: (
      <Trans id="admin.monitoring.step.connections_high">
        Raise {maxConnections}, or see in the README what holds them.
      </Trans>
    ),
  },
};

const WORK_CAUSES: Record<string, CauseWords> = {
  outbox_lag: {
    what: <Trans id="admin.monitoring.cause.outbox_lag">Events have waited over a minute.</Trans>,
    step: seeWorker,
  },
  jobs_not_installed: {
    what: <Trans id="admin.monitoring.cause.jobs_not_installed">The job queue's tables are missing.</Trans>,
    step: null,
  },
  job_lag: {
    what: <Trans id="admin.monitoring.cause.job_lag">A job has been due for over two minutes.</Trans>,
    step: seeWorker,
  },
  partitions_short: {
    what: (
      <Trans id="admin.monitoring.cause.partitions_short">
        A table split by time has too few parts for the time ahead.
      </Trans>
    ),
    step: (
      <Trans id="admin.monitoring.step.partitions_short">Read the worker's log for {ensurePartitions}.</Trans>
    ),
  },
  post_overdue: {
    what: (
      <Trans id="admin.monitoring.cause.post_overdue">
        A due post has waited over 5 minutes with nothing taking it.
      </Trans>
    ),
    step: seeWorker,
  },
};

/** A cause in a few words, for one that could not be checked; an unknown code is given as it came. */
export function useCauseName(): (code: string) => string {
  const { t } = useLingui();
  const names: Record<string, string> = {
    restored_copy: t({ id: "admin.monitoring.name.restored_copy", message: "restored copy" }),
    ledger_unreadable: t({ id: "admin.monitoring.name.ledger_unreadable", message: "restore records" }),
    no_worker: t({ id: "admin.monitoring.name.no_worker", message: "workers" }),
    copy_vanished: t({ id: "admin.monitoring.name.copy_vanished", message: "servers that stopped" }),
    figures_old: t({ id: "admin.monitoring.name.figures_old", message: "server figures" }),
    storage_low: t({ id: "admin.monitoring.name.storage_low", message: "disk space" }),
    memory_high: t({ id: "admin.monitoring.name.memory_high", message: "memory" }),
    outbox_lag: t({ id: "admin.monitoring.name.outbox_lag", message: "waiting events" }),
    jobs_not_installed: t({ id: "admin.monitoring.name.jobs_not_installed", message: "job queue" }),
    job_lag: t({ id: "admin.monitoring.name.job_lag", message: "late jobs" }),
    partitions_short: t({ id: "admin.monitoring.name.partitions_short", message: "table parts" }),
    purge_overdue: t({ id: "admin.monitoring.name.purge_overdue", message: "late deletions" }),
    post_overdue: t({ id: "admin.monitoring.name.post_overdue", message: "late posts" }),
    stuck_operation: t({ id: "admin.monitoring.name.stuck_operation", message: "stalled publishes" }),
    reconcile_overdue: t({ id: "admin.monitoring.name.reconcile_overdue", message: "late checks" }),
    connections_high: t({ id: "admin.monitoring.name.connections_high", message: "database connections" }),
    network_failing: t({ id: "admin.monitoring.name.network_failing", message: "failing networks" }),
    api_version_ending: t({
      id: "admin.monitoring.name.api_version_ending",
      message: "API version ending",
    }),
    token_refresh_config: t({ id: "admin.monitoring.name.token_refresh_config", message: "access renewal" }),
  };
  return (code) => names[code] ?? code;
}

// The causes that name the network they are about.
function useNetworkCauses(): (cause: Cause) => CauseWords | undefined {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  const nameOf = useNameOf();
  return ({ cause, provider_id: id, count = 0 }) => {
    if (id === undefined) return undefined;
    const provider = <DirText>{nameOf(id)}</DirText>;
    const name = isolate(nameOf(id));
    const shown = formatNumber(count, prefs);
    switch (cause) {
      case "network_failing":
        return {
          what: (
            <Trans id="admin.monitoring.cause.network_failing">
              Most of the last posts to {provider} failed.
            </Trans>
          ),
          step: (
            <Trans id="admin.monitoring.step.network_failing">
              Read the reasons under Publishing, and the status page of {provider}.
            </Trans>
          ),
        };
      case "api_version_ending":
        return {
          what: t({
            id: "admin.monitoring.cause.api_version_ending",
            message: plural(count, {
              0: `${name}: the API version Shoutory uses has reached its end date.`,
              one: `${name}: the API version Shoutory uses ends in ${shown} day.`,
              other: `${name}: the API version Shoutory uses ends in ${shown} days.`,
            }),
          }),
          step: <Trans id="admin.monitoring.step.api_version_ending">Update Shoutory.</Trans>,
        };
      case "token_refresh_config":
        return {
          what: t({
            id: "admin.monitoring.cause.token_refresh_config",
            message: plural(count, {
              one: `${name}: Shoutory cannot renew access for ${shown} channel.`,
              other: `${name}: Shoutory cannot renew access for ${shown} channels.`,
            }),
          }),
          step: (
            <Trans id="admin.monitoring.step.token_refresh_config">
              Check this network's app credentials.
            </Trans>
          ),
        };
      default:
        return undefined;
    }
  };
}

/** One cause in words with its first step; a code this page has no words for is shown as it came. */
export function useCauseWords(compose: boolean): (cause: Cause) => CauseWords {
  const counted = useCounted();
  const publishes = usePublishCounted();
  const networks = useNetworkCauses();
  return (cause) => {
    const known =
      counted(cause) ??
      publishes(cause) ??
      networks(cause) ??
      SERVER_CAUSES[cause.cause] ??
      WORK_CAUSES[cause.cause];
    if (known) return { what: known.what, step: toolSteps(compose)[cause.cause] ?? known.step };
    const code = <code dir="ltr">{cause.cause}</code>;
    return {
      what: <Trans id="admin.monitoring.cause.other">A problem this page has no words for: {code}.</Trans>,
      step: <Trans id="admin.monitoring.step.other">Read the server's log.</Trans>,
    };
  };
}
