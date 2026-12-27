// Holds the figures the copy reports of itself against what docker stats said at the same moment.
const MiB = 1024 * 1024;
// A look once a second, one reading of docker stats (about 1.5 s on the CI runners) and docker's own sample a second.
export const AT_THE_SAME_MOMENT_MS = 5_000;

const moment = (at) => new Date(at).toISOString();
const inMiB = (bytes) => `${Math.round(bytes / MiB)} MiB`;

/**
 * What the kill step saw, for a kill that was not counted. `state` is docker's of the container, `hog` how the exec that
 * takes the memory ended, `events` the text of memory.events (null when the container cannot be asked), `minutes` the
 * reported rows.
 */
export function sawAtTheKill({ state, hog, events, minutes }) {
  const said = hog.stderr.trim();
  return [
    `the container is ${state.Status}, OOMKilled ${state.OOMKilled}, exit ${state.ExitCode}`,
    `the hog ended ${hog.status}${said ? `: ${said.split("\n").slice(-6).join(" | ")}` : ""}`,
    events === null ? "memory.events not readable" : `memory.events ${events.trim().split("\n").join(", ")}`,
    `reported minutes: ${minutes || "none"}`,
  ].join("; ");
}

/**
 * Null when the copy agrees with docker, else why not. `readings` are {at, cpu, memory} with cpu in percent of one
 * processor; `seenAt` is when the copy's row was seen. Docker's memory can step between two readings, so agreeing with
 * any one of the last few is agreeing.
 */
export function disagreement(found, readings, seenAt) {
  const near = readings.filter(({ at }) => at <= seenAt && at >= seenAt - AT_THE_SAME_MOMENT_MS);
  if (near.length === 0)
    return `no docker stats reading in the ${AT_THE_SAME_MOMENT_MS / 1000} s before the copy's row was seen at ${moment(seenAt)}`;

  const said = [
    `the copy says ${inMiB(found.mem_peak)} and ${JSON.stringify(found)}, seen at ${moment(seenAt)}`,
    `docker stats says ${near
      .map(({ at, cpu, memory }) => `${cpu}% and ${inMiB(memory)} at ${moment(at)}`)
      .join(", ")}`,
  ].join("; ");

  const share = found.cpu_used / found.cpu_allowed;
  if (!near.some(({ cpu }) => Math.abs(share - cpu / 100) <= 0.1))
    return `processor use differs by more than 10 points: ${said}`;

  const agrees = ({ memory }) => Math.abs(found.mem_peak - memory) <= Math.max(memory * 0.1, 32 * MiB);
  return near.some(agrees) ? null : `memory differs: ${said}`;
}
