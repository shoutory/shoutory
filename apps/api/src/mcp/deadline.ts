import { ToolFailure } from "./result.js";
import type { ToolDef } from "./tool.js";

/** Every tool answers by then, under the thirty seconds clients wait. */
export const DEADLINE_MS = 28_000;

function lateOf(def: ToolDef): ToolFailure {
  if (def.annotations.readOnlyHint)
    return new ToolFailure(
      "unavailable",
      "Shoutory did not answer in time.",
      "Wait a little and call again.",
      5,
    );
  // A write with no key cannot be repeated safely: the person looks first.
  if (def.shownBy !== undefined)
    return new ToolFailure(
      "still_running",
      "This did not finish in time and may have been done.",
      `Look with ${def.shownBy} before you try again.`,
    );
  return new ToolFailure(
    "still_running",
    "This is still being done.",
    "Send the same call again with the same idempotency_key to get its result.",
  );
}

// The work goes on past the deadline, so that a repeat of the call finds what it made.
export function byDeadline<T>(
  def: ToolDef,
  work: Promise<T>,
  ms: number,
  failedLate: (error: unknown) => void,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let over = false;
    const timer = setTimeout(() => {
      over = true;
      reject(lateOf(def));
    }, ms);
    work.then(
      (made) => {
        clearTimeout(timer);
        resolve(made);
      },
      (error: unknown) => {
        clearTimeout(timer);
        if (over) failedLate(error);
        else reject(error);
      },
    );
  });
}
