import type { StorageDriver } from "@shoutory/core/storage";
import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import type { Logger } from "../logging/logger.js";
import { deletePrefix } from "../storage/prefix.js";
import { tryLedger } from "./ledger-trial.js";

export interface PurgeDeps {
  readonly pool: AppPool;
  readonly storage: StorageDriver;
  /** The ledger's own driver: it is tried before anything is revoked or removed. */
  readonly ledger: StorageDriver;
  readonly now: Date;
  readonly logger?: Logger;
  /** Told of each subject whose purge threw, so a caller that must not go on can name it. */
  readonly onFailure?: (failed: {
    readonly kind: "workspace" | "organization";
    readonly subject: string;
  }) => void;
  /** Ends the workspace's provider tokens where the provider supports it; false while a revoke is still pending. */
  readonly revoke?: (workspaceId: string) => Promise<boolean>;
  /** A stopping process takes no further subject. */
  readonly closing?: AbortSignal | undefined;
  /** True once the run has to stop: no further subject or batch is taken, and what is left stays due. */
  readonly over?: (() => boolean) | undefined;
}

const stopping = (deps: PurgeDeps): boolean => deps.closing?.aborted === true || deps.over?.() === true;

export type PurgeOutcome =
  "purged" | "waiting" | "objects_left" | "revoke_pending" | "not_due" | "gone" | "failed";

const BATCH = 50;

/** The storage folders that belong to one workspace: its media, its exports and its audit exports. */
const workspaceFolders = (workspaceId: string): string[] => [
  `ws/${workspaceId}/`,
  `exports/${workspaceId}/`,
  `audit-exports/${workspaceId}/`,
];

/** A workspace or an organization to purge. */
export interface Due {
  readonly kind: "workspace" | "organization";
  readonly subject_id: string;
}

// Every call of the database is one batch in a transaction of its own, repeated while it answers that more remains. A
// stopping run takes no further batch: the subject stays due.
async function inBatches<T>(
  deps: PurgeDeps,
  batch: () => Promise<T>,
  more: (answer: T) => boolean,
): Promise<T | undefined> {
  let answer = await batch();
  while (more(answer)) {
    if (stopping(deps)) return undefined;
    answer = await batch();
  }
  return answer;
}

type Probed = { workspace_id: string; outcome: string }[];

// The wait for work that may have had an effect is the next scheduled run, never a held transaction: the probe ends the
// effect-free operations and only reads the rest.
function probe(deps: PurgeDeps, due: Due): Promise<Probed | undefined> {
  const batch = () =>
    withSystem(deps.pool, "purge", async (tx) => {
      const found = await tx.query<Probed[number]>(
        "SELECT workspace_id, outcome FROM app.purge_probe($1, $2, $3)",
        [due.kind, due.subject_id, deps.now],
      );
      return found.rows;
    });
  return inBatches(deps, batch, (rows) => rows.some((row) => row.outcome === "more"));
}

async function removeRows(deps: PurgeDeps, due: Due): Promise<PurgeOutcome> {
  const batch = () =>
    withSystem(deps.pool, "purge", async (tx) => {
      const done = await tx.query<{ outcome: PurgeOutcome | "more" }>(
        due.kind === "workspace"
          ? "SELECT app.purge_workspace($1, $2) AS outcome"
          : "SELECT app.purge_organization($1, $2) AS outcome",
        [due.subject_id, deps.now],
      );
      return done.rows[0]?.outcome ?? "gone";
    });
  const outcome = await inBatches(deps, batch, (answer) => answer === "more");
  return outcome === undefined || outcome === "more" ? "waiting" : outcome;
}

// The apps a workspace registered hold grants in other workspaces, so they end in a transaction of their own.
const removeApps = (deps: PurgeDeps, workspaceId: string) =>
  withSystem(deps.pool, "purge", (tx) =>
    tx.query("SELECT app.purge_workspace_apps($1, $2)", [workspaceId, deps.now]),
  );

// Tokens are ended and objects are deleted before any row goes, and the salt goes last in the database call, so a run
// that stops anywhere is resumed by the next one and leaves nothing that cannot be reached again.
async function readyWorkspaces(deps: PurgeDeps, ids: string[]): Promise<PurgeOutcome | undefined> {
  for (const id of ids) {
    if (deps.revoke !== undefined && !(await deps.revoke(id))) return "revoke_pending";
    for (const folder of workspaceFolders(id)) {
      if (!(await deletePrefix(deps.storage, folder)).complete) return "objects_left";
    }
    await removeApps(deps, id);
  }
  return undefined;
}

async function purgeOne(deps: PurgeDeps, due: Due): Promise<PurgeOutcome> {
  await tryLedger(deps.ledger);
  const probed = await probe(deps, due);
  if (probed === undefined) return "waiting";
  // An organization with no workspace left has no row here: the call that removes it checks its date itself.
  if (probed.some((row) => row.outcome === "waiting")) return "waiting";
  const ready = probed.filter((row) => row.outcome === "ready").map((row) => row.workspace_id);
  const stopped = await readyWorkspaces(deps, ready);
  if (stopped !== undefined) return stopped;
  return removeRows(deps, due);
}

// One subject that fails must not stop the ones after it: the failure is logged and counted, and the next run asks again.
async function purgeOneSafely(deps: PurgeDeps, due: Due): Promise<PurgeOutcome> {
  try {
    return await purgeOne(deps, due);
  } catch (error) {
    deps.logger?.error({ err: error, kind: due.kind, subject: due.subject_id }, "purge failed");
    deps.onFailure?.({ kind: due.kind, subject: due.subject_id });
    return "failed";
  }
}

/** One run as the job system sees it: it ends with an error naming how many subjects failed, after trying them all. */
export async function runPurgeJob(deps: PurgeDeps): Promise<void> {
  const counts = await runPurges(deps);
  if (counts.failed > 0) throw new Error(`${counts.failed} purge${counts.failed === 1 ? "" : "s"} failed`);
}

/** One run: everything whose grace has ended. A workspace that is not finished is asked for again by the next run. */
export async function runPurges(deps: PurgeDeps): Promise<Record<PurgeOutcome, number>> {
  const due = await withSystem(deps.pool, "purge", (tx) =>
    tx.query<Due>("SELECT kind, subject_id FROM app.purge_due($1, $2)", [deps.now, BATCH]),
  );
  return purgeSubjects(deps, due.rows);
}

/** Purges these subjects and no other. The database still refuses one whose grace has not ended. */
export async function purgeSubjects(
  deps: PurgeDeps,
  subjects: readonly Due[],
): Promise<Record<PurgeOutcome, number>> {
  const counts: Record<PurgeOutcome, number> = {
    purged: 0,
    waiting: 0,
    objects_left: 0,
    revoke_pending: 0,
    not_due: 0,
    gone: 0,
    failed: 0,
  };
  for (const one of subjects) {
    if (stopping(deps)) break;
    const outcome = await purgeOneSafely(deps, one);
    counts[outcome] += 1;
    if (outcome !== "purged")
      deps.logger?.info({ kind: one.kind, subject: one.subject_id, outcome }, "purge waits");
  }
  return counts;
}
