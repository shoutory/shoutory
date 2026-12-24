// A job is failed at 15 minutes: a run takes no further work from 12 on, so what it has begun can still end.
const RUN_LIMIT_MS = 12 * 60_000;

/** Whether this run has to stop: its time is nearly up, or the job system has given it up. */
export function runOver(clock: () => number, signal?: AbortSignal): () => boolean {
  const until = clock() + RUN_LIMIT_MS;
  return () => signal?.aborted === true || clock() >= until;
}
