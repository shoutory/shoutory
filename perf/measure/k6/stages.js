// Stage arithmetic of the load script. It imports nothing from k6, so the script and its tests load the same code.

const seconds = (text) => {
  const [, number, unit] = /^(\d+)(s|m)$/.exec(text);
  return Number(number) * (unit === "m" ? 60 : 1);
};

/** The second at which each stage ends, counted from the start of the run. */
export function endsOf(stages) {
  let elapsed = 0;
  return stages.map((stage) => {
    elapsed += seconds(stage.duration);
    return elapsed;
  });
}

/** The stage a moment falls in: the first whose end is after it, and the last one once the run is past its end. */
export function stageAt(ends, elapsedSeconds) {
  const at = ends.findIndex((end) => elapsedSeconds < end);
  return at === -1 ? ends.length - 1 : at;
}

/**
 * A scenario's numbers beside each stage of its plan, from the metrics of k6's summary. k6 leaves out a metric that got no
 * sample, so a stage the load was stopped before is one with no request.
 */
export function stageFigures(metrics, name, { stages, totals }) {
  return stages.map((stage, at) => {
    const values = (metric) => metrics[`${name}_${metric}_stage_${at}`]?.values;
    const count = (metric) => values(metric)?.count ?? 0;
    const failures = values("failure");
    const requests = failures ? failures.passes + failures.fails : 0;
    return {
      target: stage.target,
      total: totals ? totals[at] : stage.target,
      duration: stage.duration,
      requests,
      p95: requests === 0 ? null : values("latency")["p(95)"],
      median: requests === 0 ? null : values("latency").med,
      failureRate: requests === 0 ? null : failures.rate,
      limited: count("limited"),
      unanswered: count("unanswered"),
      late: count("late"),
      slow: count("slow"),
      gaveUp: count("gave_up"),
      retries: count("retries"),
      dropped: 0,
    };
  });
}

/**
 * The stages with the dropped iterations put on the stage the run had reached when it ended. k6 counts drops for a whole
 * scenario, not for a stage, and a run with abort rules ends at its first drop, so the end of the run is where they happened.
 */
export function withDrops(stages, ends, dropped, elapsedSeconds) {
  const at = stageAt(ends, elapsedSeconds);
  return stages.map((stage, index) => ({ ...stage, dropped: index === at ? dropped : 0 }));
}
