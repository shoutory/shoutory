// A browser's zone data may be older than the server's, and `Intl` and `Temporal` throw for a name they do not have.
// The browser is the only one that can say, and every page asks, so this file stays small and imports nothing.
const answers = new Map<string, boolean>();

export function browserKnowsZone(zone: string): boolean {
  let known = answers.get(zone);
  if (known === undefined) {
    try {
      new Intl.DateTimeFormat("en", { timeZone: zone });
      known = true;
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      known = false;
    }
    answers.set(zone, known);
  }
  return known;
}

/** A browser never changes its answer; a test that plants a zone does, and starts afresh. */
export const forgetZoneAnswers = () => answers.clear();

/** The zone to show a moment in: its own, or UTC where this browser cannot draw it. */
export const shownZone = (zone: string): string => (browserKnowsZone(zone) ? zone : "UTC");
