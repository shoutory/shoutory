/**
 * Turns many wake-ups into few runs: one after a quiet time runs at once, and those of the next `ms` are answered by
 * one run at their end.
 */
export function createWakeGate(run: () => void, ms: number): { wake(): void; close(): void } {
  let window: NodeJS.Timeout | undefined;
  let waiting = false;
  const wake = (): void => {
    if (window !== undefined) {
      waiting = true;
      return;
    }
    window = setTimeout(() => {
      window = undefined;
      if (!waiting) return;
      waiting = false;
      wake();
    }, ms);
    window.unref();
    run();
  };
  return {
    wake,
    close() {
      clearTimeout(window);
      waiting = false;
    },
  };
}
