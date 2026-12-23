// A file is held whole in memory while it goes out, so a process sends one video at a time.
let busy = false;
const waiting = new Set<() => void>();

function pass(): void {
  const [next] = waiting;
  if (next === undefined) {
    busy = false;
    return;
  }
  waiting.delete(next);
  next();
}

/** The turn to send, as the function that gives it back; null when a signal ended the wait first. */
export async function takeVideoSlot(stop: AbortSignal): Promise<(() => void) | null> {
  if (stop.aborted) return null;
  if (!busy) {
    busy = true;
    return pass;
  }
  return new Promise((resolve) => {
    const grant = () => {
      stop.removeEventListener("abort", giveUp);
      resolve(pass);
    };
    const giveUp = () => {
      waiting.delete(grant);
      resolve(null);
    };
    waiting.add(grant);
    stop.addEventListener("abort", giveUp, { once: true });
  });
}
