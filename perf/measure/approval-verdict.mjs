// The rows of the approval measurement: a read that answers and a post that is sent are guarantees, how soon is a speed.
const row = (name, value, limit, unit, pass, extra = {}) => ({ name, value, limit, unit, pass, ...extra });
const speed = { kind: "speed" };

/** `result` is what the measurement wrote; a read with no times and a claim that never happened are broken. */
export function approvalRows({ reads, claim }, { readMs, claimSeconds, due }) {
  const ofReads = Object.entries(reads).flatMap(([name, one]) => {
    const p95 = one?.p95;
    const answered = Number.isFinite(p95);
    const rows = [row(`approval ${name} read answered`, answered ? 1 : null, null, "series", answered)];
    if (answered) rows.push(row(`approval ${name} read p95`, p95, readMs, "ms", p95 < readMs, speed));
    return rows;
  });
  return [
    ...ofReads,
    row("approval due posts published", claim.published, due, "posts", claim.published >= due),
    row(
      "approval claim delay",
      claim.maxDelaySeconds,
      claimSeconds,
      "s",
      claim.maxDelaySeconds <= claimSeconds,
      speed,
    ),
  ];
}
