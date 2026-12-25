import { Trans } from "@lingui/react/macro";
import type { ReactNode } from "react";
import type { Grow, GrowStep, StepId } from "./monitoring-answer";
import { Count } from "./monitoring-figures";

interface Words {
  readonly name: ReactNode;
  readonly gives: ReactNode;
  /** What taking the step needs, whatever runs the server. */
  readonly needs: ReactNode;
}

export const STEP_WORDS: Record<StepId, Words> = {
  worker: {
    name: <Trans id="admin.grow.worker">Another worker</Trans>,
    gives: <Trans id="admin.grow.worker.gives">Takes more posts, media and other jobs at once.</Trans>,
    needs: (
      <Trans id="admin.grow.worker.needs">
        Needs one more copy with the role worker, with the same keys, secrets and storage.
      </Trans>
    ),
  },
  web: {
    name: <Trans id="admin.grow.web">Another web copy</Trans>,
    gives: (
      <Trans id="admin.grow.web.gives">
        Answers more requests at once, and one copy keeps serving while another restarts.
      </Trans>
    ),
    needs: <Trans id="admin.grow.web.needs">Needs a load balancer of your own in front of the copies.</Trans>,
  },
  machine: {
    name: <Trans id="admin.grow.machine">More processors or memory</Trans>,
    gives: <Trans id="admin.grow.machine.gives">Gives every copy more room.</Trans>,
    needs: (
      <Trans id="admin.grow.machine.needs">
        Needs a bigger machine, or a higher container limit where you set one.
      </Trans>
    ),
  },
  connections: {
    name: <Trans id="admin.grow.connections">More database connections</Trans>,
    gives: <Trans id="admin.grow.connections.gives">Lets more copies run.</Trans>,
    needs: (
      <Trans id="admin.grow.connections.needs">
        Needs a higher max_connections on the database, which restarts it.
      </Trans>
    ),
  },
  database: {
    name: <Trans id="admin.grow.database">A bigger or separate database</Trans>,
    gives: (
      <Trans id="admin.grow.database.gives">Gives the database its own processors, memory and disk.</Trans>
    ),
    needs: <Trans id="admin.grow.database.needs">Needs a backup and a restore, as the guide says.</Trans>,
  },
  s3: {
    name: <Trans id="admin.grow.s3">Files on S3</Trans>,
    gives: (
      <Trans id="admin.grow.s3.gives">
        Takes uploads off this machine's disk and lets a second machine share them.
      </Trans>
    ),
    needs: <Trans id="admin.grow.s3.needs">Needs a bucket and its keys in the S3 settings.</Trans>,
  },
};

/** How many there are now, for the steps whose figure is a count. */
export function Now({ step }: { step: GrowStep }) {
  if (step.now === null) return null;
  const count = <Count value={step.now} />;
  if (step.step === "worker") return <Trans id="admin.grow.workers_now">Workers now: {count}</Trans>;
  if (step.step === "web") return <Trans id="admin.grow.web_now">Web copies now: {count}</Trans>;
  return <Trans id="admin.grow.connections_now">Usable connections now: {count}</Trans>;
}

/** Why a step is not safe or cannot be done with a line. */
export function Blocked({ step, connections }: { step: GrowStep; connections: Grow["connections"] }) {
  const needed = <Count value={connections.needed} />;
  const free = <Count value={connections.free} />;
  switch (step.blocked) {
    case "no_room":
      return (
        <Trans id="admin.grow.no_room">
          A worker needs {needed} free database connections and {free} are free. Allow more connections first.
        </Trans>
      );
    case "room_unknown":
      return (
        <Trans id="admin.grow.room_unknown">
          Whether this is safe is not known: the database figures are not complete.
        </Trans>
      );
    case "already":
      return <Trans id="admin.grow.already">Files are on S3 already.</Trans>;
    default:
      return null;
  }
}

/** The step that answers each tight spot; where there is none, adding something would not help. */
export const SUGGESTED: Record<Grow["tight"], StepId | null> = {
  connections: "connections",
  memory: "machine",
  storage: "s3",
  worker_busy: "worker",
  waiting_elsewhere: null,
  jobs_late: null,
  web_busy: "web",
  none: null,
  unknown: null,
};

export const TIGHT_WORDS: Record<Grow["tight"], ReactNode> = {
  connections: (
    <Trans id="admin.grow.tight.connections">
      The database is close to its connection limit. Allow more connections.
    </Trans>
  ),
  memory: <Trans id="admin.grow.tight.memory">A server is short of memory. Give it more memory.</Trans>,
  storage: (
    <Trans id="admin.grow.tight.storage">
      Disk space is low. Free or add disk space, or keep files on S3.
    </Trans>
  ),
  worker_busy: (
    <Trans id="admin.grow.tight.worker_busy">Jobs are late and the workers are busy. Add a worker.</Trans>
  ),
  waiting_elsewhere: (
    <Trans id="admin.grow.tight.waiting_elsewhere">
      Jobs are late while the workers have time: a network is slow or limiting. More workers will not help.
    </Trans>
  ),
  jobs_late: (
    <Trans id="admin.grow.tight.jobs_late">
      Jobs are late. How busy the workers are is not known yet, so no step is named.
    </Trans>
  ),
  web_busy: (
    <Trans id="admin.grow.tight.web_busy">
      Answers are slow and the web server is busy. Add processors or another web copy.
    </Trans>
  ),
  none: <Trans id="admin.grow.tight.none">Nothing needs growing.</Trans>,
  unknown: (
    <Trans id="admin.grow.tight.unknown">
      Some figures could not be checked, so what is tight is not known.
    </Trans>
  ),
};
