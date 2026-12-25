// The upper bounds of the time bands in ms; one more band holds everything slower.
const BOUNDS = [10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000] as const;
/** The last bound there is: of a request slower than this, only that it was slower is known. */
export const SLOWEST_BOUND_MS = 10_000;
const MINUTE = 60_000;
// The database takes a minute up to a day old; one a minute short of that is given up.
const KEPT_MS = 24 * 60 * MINUTE - MINUTE;

/** What the copy measured of itself, under the names the database reads them by. */
export interface Figures {
  readonly cpu_used: number | null;
  readonly cpu_allowed: number | null;
  readonly mem_peak: number | null;
  readonly mem_limit: number | null;
  readonly mem_machine: number;
  readonly new_kills: number | null;
  readonly storage_free: number | null;
  readonly storage_total: number | null;
  readonly ffmpeg: string | null;
}

export interface MinuteTotals extends Partial<Figures> {
  total: number;
  failed: number;
  refused: number;
  readonly bands: number[];
}

const added = (a: number | null | undefined, b: number | null) =>
  a == null && b === null ? null : (a ?? 0) + (b ?? 0);
const higher = (a: number | null | undefined, b: number | null) =>
  a == null || b === null ? (b ?? a ?? null) : Math.max(a, b);

// Several samples in one minute: the highest memory and every kill; processor time is the last one that was known.
const merged = (held: MinuteTotals, sample: Figures): Figures => ({
  ...sample,
  cpu_used: sample.cpu_used ?? held.cpu_used ?? null,
  mem_peak: higher(held.mem_peak, sample.mem_peak),
  new_kills: added(held.new_kills, sample.new_kills),
});

/**
 * The requests of each minute, held until the database has them. A minute is named by the database's clock as last
 * heard, carried on by the process's own steady clock, and a name is never given to an earlier time again.
 */
export function createRequestMinutes(steady: () => number = () => performance.now()) {
  const minutes = new Map<number, MinuteTotals>();
  let heard = { database: Date.now(), at: steady() };
  let latest = 0;

  const current = () => {
    const now = heard.database + steady() - heard.at;
    latest = Math.max(latest, now - (now % MINUTE));
    return latest;
  };
  const totalsOf = (minute: number) => {
    let totals = minutes.get(minute);
    if (totals === undefined) {
      totals = { total: 0, failed: 0, refused: 0, bands: Array<number>(BOUNDS.length + 1).fill(0) };
      minutes.set(minute, totals);
    }
    return totals;
  };

  return {
    /** One answered request; a stream has no duration. */
    count(status: number, ms: number | undefined): void {
      const totals = totalsOf(current());
      totals.total += 1;
      if (status >= 500) totals.failed += 1;
      else if (status >= 400) totals.refused += 1;
      if (ms === undefined) return;
      const band = BOUNDS.findIndex((bound) => ms <= bound);
      const at = band === -1 ? BOUNDS.length : band;
      totals.bands[at] = (totals.bands[at] ?? 0) + 1;
    },
    /** A sample of the copy's figures, taken into the running minute. */
    measured(sample: Figures): void {
      const totals = totalsOf(current());
      Object.assign(totals, merged(totals, sample));
    },
    heard(database: Date): void {
      heard = { database: database.getTime(), at: steady() };
    },
    /** What the database does not have for good, oldest first; the running minute is always among them. */
    unsent(): { readonly minute: Date; readonly totals: MinuteTotals }[] {
      const now = current();
      totalsOf(now);
      for (const minute of minutes.keys()) if (now - minute >= KEPT_MS) minutes.delete(minute);
      // Copies, so what is written is what was counted up to here.
      return [...minutes]
        .sort(([a], [b]) => a - b)
        .map(([minute, totals]) => ({
          minute: new Date(minute),
          totals: { ...totals, bands: [...totals.bands] },
        }));
    },
    /** The database has these totals of the minute. It stays while it runs or has had more since. */
    sent(minute: Date, total: number): void {
      const at = minute.getTime();
      if (at < latest && minutes.get(at)?.total === total) minutes.delete(at);
    },
  };
}

export type RequestMinutes = ReturnType<typeof createRequestMinutes>;

/** The band bound 95 in 100 timed requests stay within: Infinity past the last bound, null where none was timed. */
export function p95(bands: readonly number[]): number | null {
  const timed = bands.reduce((sum, count) => sum + count, 0);
  if (timed === 0) return null;
  let seen = 0;
  const at = bands.findIndex((count) => {
    seen += count;
    return seen * 100 >= timed * 95;
  });
  return BOUNDS[at] ?? Number.POSITIVE_INFINITY;
}
