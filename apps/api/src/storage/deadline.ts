// A removal on a disk that hangs never ends and cannot be cancelled, so a run stops waiting for it at its deadline and
// leaves the file to a later run. A removal is given this long even in a run with less time left.
const LEAST_MS = 1000;

export const removalDeadline = (runMs: number): AbortSignal => AbortSignal.timeout(Math.max(runMs, LEAST_MS));

/** True when `work` ended first; false when the deadline did, whatever `work` does afterwards. */
export function beforeDeadline(work: Promise<unknown>, deadline: AbortSignal): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const giveUp = () => resolve(false);
    deadline.addEventListener("abort", giveUp, { once: true });
    if (deadline.aborted) giveUp();
    work.then(() => resolve(true), reject).finally(() => deadline.removeEventListener("abort", giveUp));
  });
}
