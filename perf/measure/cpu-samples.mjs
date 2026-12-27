// What each container of the stack takes of the processor while something is measured. `docker stats` takes a second or
// more to answer, so it is asked without blocking the process that drives the load and times it.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const STATS_TIMEOUT_MS = 15_000;
const EVERY_MS = 5_000;
// Over six hours of one sample each five seconds for a stack of seven containers.
const MOST_SAMPLES = 35_000;

// docker stats prints "12.34%": the share of one core, so it can pass 100 on a container with several.
const dockerStats = async (id) =>
  (
    await promisify(execFile)("docker", ["stats", "--no-stream", "--format", "{{.CPUPerc}}", id], {
      timeout: STATS_TIMEOUT_MS,
    })
  ).stdout;

/**
 * Samples `containers` (a name for each id) every `everyMs`, one look at a time, keeping at most `most` samples. A container
 * that does not answer is left out of that look. `stop()` waits for the look in flight and answers the samples.
 */
export function startCpuSamples({ containers, everyMs = EVERY_MS, ask = dockerStats, most = MOST_SAMPLES }) {
  const began = Date.now();
  const samples = [];
  let looking = null;
  const look = async () => {
    const second = Math.round((Date.now() - began) / 1000);
    const asked = Object.entries(containers).map(async ([name, id]) => ({
      second,
      name,
      cpuPercent: Number.parseFloat(await ask(id)),
    }));
    for (const one of await Promise.allSettled(asked))
      if (one.status === "fulfilled" && samples.length < most) samples.push(one.value);
  };
  const timer = setInterval(() => {
    looking ??= look().finally(() => {
      looking = null;
    });
  }, everyMs);
  return {
    async stop() {
      clearInterval(timer);
      await looking;
      return samples;
    },
  };
}
