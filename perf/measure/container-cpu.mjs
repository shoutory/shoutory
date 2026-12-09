// How busy the stack's containers were during a run, from `docker stats`, so a database that is short of cores can be told
// from one that is waiting. CPU is docker's own figure: a percent of one core, so 200 is two cores fully used.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** One `docker stats --no-stream` call for the named containers, as id, name and CPU percent separated by tabs. */
export async function dockerStats(names) {
  const { stdout } = await execFileAsync(
    "docker",
    ["stats", "--no-stream", "--format", "{{.ID}}\t{{.Name}}\t{{.CPUPerc}}", ...names],
    { encoding: "utf8", timeout: 30_000 },
  );
  return stdout;
}

/** The rows of a stats answer that carry a number; a line with "--" for the percent (a stopped container) is left out. */
export function parseStats(text) {
  return text
    .split("\n")
    .map((line) => line.split("\t"))
    .filter((parts) => parts.length === 3)
    .map(([id, name, cpu]) => ({ id, name, cpu: Number.parseFloat(cpu) }))
    .filter((row) => Number.isFinite(row.cpu));
}

// A role is named by a container's name or by its id, which `docker stats` shortens to twelve characters.
const roleOf = (containers, row) =>
  Object.keys(containers).find(
    (role) => containers[role] === row.name || containers[role].startsWith(row.id),
  );

const MAX_FAILURES = 10;

/**
 * Samples `containers` (role to container name or id) every `intervalMs`, one round after the previous one ended, and
 * answers from `stop()` with the samples, the core count of the machine and what went wrong. Rounds past `maxSamples` are
 * not kept, and the answer says so; a round that fails is counted and the next one still runs.
 */
export function startContainerSampler({
  containers,
  cores,
  readStats = dockerStats,
  intervalMs = 5000,
  maxSamples = 5000,
  now = Date.now,
}) {
  const began = now();
  const samples = [];
  const failures = [];
  let truncated = false;
  let stopped = false;
  let timer;
  let wake = () => undefined;
  const wait = () =>
    new Promise((resolve) => {
      wake = resolve;
      timer = setTimeout(resolve, intervalMs);
    });
  const round = async () => {
    try {
      const rows = parseStats(await readStats(Object.values(containers)));
      const cpuPercent = {};
      for (const row of rows) {
        const role = roleOf(containers, row);
        if (role) cpuPercent[role] = row.cpu;
      }
      if (stopped) return;
      if (samples.length >= maxSamples) truncated = true;
      else samples.push({ at: Math.round((now() - began) / 100) / 10, cpuPercent });
    } catch (error) {
      if (failures.length < MAX_FAILURES) failures.push(String(error.message).slice(0, 200));
    }
  };
  const loop = (async () => {
    while (!stopped) {
      await round();
      if (!stopped) await wait();
    }
  })();
  let result;
  return {
    async stop() {
      if (result) return result;
      stopped = true;
      clearTimeout(timer);
      wake();
      await loop;
      result = {
        cores,
        intervalMs,
        startedAt: new Date(began).toISOString(),
        unit: "percent of one core",
        samples,
        truncated,
        failures,
      };
      return result;
    },
  };
}
