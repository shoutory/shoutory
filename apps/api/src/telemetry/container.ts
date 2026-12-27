import { readFile } from "node:fs/promises";
import { totalmem } from "node:os";
import type { Logger } from "../logging/logger.js";

export interface ContainerFigures {
  /** Processors' worth of time used since the last sample; null on the first. */
  readonly cpuUsed: number | null;
  readonly cpuAllowed: number | null;
  /** What the container holds, less file pages the kernel can drop at once. Swap is not in it. */
  readonly memUsed: number | null;
  /** Null where the container has no limit of its own: the machine's memory is then the ceiling. */
  readonly memLimit: number | null;
  /** Processes of the container killed for memory since the last sample; 0 on the first. */
  readonly newKills: number | null;
}

/** A file's text, or undefined where there is no such file. */
type ReadText = (path: string) => Promise<string | undefined>;

const readText: ReadText = (path) => readFile(path, "utf8");

// A file that is not there is how a host without that control group looks; anything else is worth a line. The figures
// are read over and over, so a file is named once, and again only after it could be read in between.
function orNothing(read: ReadText, logger: ContainerSources["logger"]): ReadText {
  const named = new Set<string>();
  return (path) =>
    read(path).then(
      (text) => {
        named.delete(path);
        return text;
      },
      (error: unknown) => {
        if ((error as { code?: string }).code !== "ENOENT" && !named.has(path)) {
          named.add(path);
          logger?.warn({ err: error }, "a figure of the container could not be read");
        }
        return undefined;
      },
    );
}

const ROOT = "/sys/fs/cgroup";

const wholeNumber = (text: string | undefined): number | null =>
  text !== undefined && /^\s*\d+\s*$/.test(text) ? Number(text) : null;

// The value of one `name value` line.
const lineValue = (text: string | undefined, name: string): number | null =>
  wholeNumber(
    text
      ?.split("\n")
      .find((line) => line.startsWith(`${name} `))
      ?.slice(name.length + 1),
  );

// "0-3,6" names five processors.
function setSize(text: string): number | null {
  const sizes = text
    .trim()
    .split(",")
    .map((part) => {
      const [, from, to = from] = /^(\d+)(?:-(\d+))?$/.exec(part) ?? [];
      return from === undefined ? Number.NaN : Number(to) - Number(from) + 1;
    });
  const size = sizes.reduce((sum, each) => sum + each, 0);
  return size > 0 ? size : null;
}

/** The smaller of the time quota and the processor set; no quota leaves the set, and a text not understood null. */
function allowedCpus(quota: number | null | undefined, set: string | undefined): number | null {
  if (quota === null) return null;
  const size = set === undefined ? null : setSize(set);
  if (quota === undefined) return size;
  return size === null ? quota : Math.min(quota, size);
}

const quotaOf = (quota: number | null, period: number | null): number | null =>
  quota !== null && period !== null && period > 0 ? quota / period : null;

// undefined: no quota. "max 100000" is none, "50000 100000" is half a processor.
function quotaV2(text: string | undefined): number | null | undefined {
  if (text === undefined) return undefined;
  const [quota, period] = text.trim().split(" ");
  return quota === "max" ? undefined : quotaOf(wholeNumber(quota), wholeNumber(period));
}

function quotaV1(quota: string | undefined, period: string | undefined): number | null | undefined {
  if (quota === undefined || quota.trim() === "-1") return undefined;
  return quotaOf(wholeNumber(quota), wholeNumber(period));
}

interface Reading {
  readonly cpuSeconds: number | null;
  readonly cpuAllowed: number | null;
  readonly memUsed: number | null;
  readonly memLimit: number | null;
  readonly kills: number | null;
}

const NOTHING: Reading = { cpuSeconds: null, cpuAllowed: null, memUsed: null, memLimit: null, kills: null };

const scaled = (value: number | null, unit: number) => (value === null ? null : value / unit);
const lessCache = (used: number | null, cache: number | null) =>
  used === null || cache === null ? null : Math.max(0, used - cache);

async function readV2(read: ReadText, current: string): Promise<Reading> {
  const names = [
    "cpu.stat",
    "cpu.max",
    "cpuset.cpus.effective",
    "memory.stat",
    "memory.max",
    "memory.events",
  ];
  const [stat, max, set, memory, limit, events] = await Promise.all(
    names.map((name) => read(`${ROOT}/${name}`)),
  );
  return {
    cpuSeconds: scaled(lineValue(stat, "usage_usec"), 1e6),
    cpuAllowed: allowedCpus(quotaV2(max), set),
    memUsed: lessCache(wholeNumber(current), lineValue(memory, "inactive_file")),
    // "max" is no limit.
    memLimit: wholeNumber(limit),
    kills: lineValue(events, "oom_kill"),
  };
}

// Version 1 names the host's own group `/`: only a group below it is this container's.
async function isOwnGroup(read: ReadText): Promise<boolean> {
  const mounts = (await read("/proc/self/mountinfo")) ?? "";
  const root = mounts
    .split("\n")
    .map((line) => line.split(" "))
    .find((fields) => fields[4] === `${ROOT}/memory`)?.[3];
  return root !== undefined && root !== "/";
}

async function readV1(read: ReadText, machine: number): Promise<Reading> {
  const paths = [
    "cpuacct/cpuacct.usage",
    "cpu/cpu.cfs_quota_us",
    "cpu/cpu.cfs_period_us",
    "cpuset/cpuset.effective_cpus",
    "memory/memory.usage_in_bytes",
    "memory/memory.stat",
    "memory/memory.limit_in_bytes",
    "memory/memory.oom_control",
  ];
  const [usage, quota, period, set, used, stat, limit, oom] = await Promise.all(
    paths.map((path) => read(`${ROOT}/${path}`)),
  );
  const bound = wholeNumber(limit);
  return {
    cpuSeconds: scaled(wholeNumber(usage), 1e9),
    cpuAllowed: allowedCpus(quotaV1(quota, period), set),
    memUsed: lessCache(wholeNumber(used), lineValue(stat, "total_inactive_file")),
    // With no limit the file holds a number beyond any machine.
    memLimit: bound !== null && bound < machine ? bound : null,
    kills: lineValue(oom, "oom_kill"),
  };
}

async function reading(read: ReadText, machine: number): Promise<Reading> {
  const current = await read(`${ROOT}/memory.current`);
  if (current !== undefined) return readV2(read, current);
  return (await isOwnGroup(read)) ? readV1(read, machine) : NOTHING;
}

export interface ContainerSources {
  readonly read?: ReadText;
  readonly logger?: Pick<Logger, "warn">;
  /** Milliseconds on a clock that only goes forward. */
  readonly steady?: () => number;
  readonly machine?: number;
}

/** The container's own figures from its control group, on a host that is one; every figure it cannot read is null. */
export function createContainerSampler(sources: ContainerSources = {}): () => Promise<ContainerFigures> {
  const { steady = () => performance.now(), machine = totalmem() } = sources;
  const read = orNothing(sources.read ?? readText, sources.logger);
  let last: { cpuSeconds: number | null; at: number; kills: number | null } | undefined;

  return async () => {
    const { cpuSeconds, kills, ...held } = await reading(read, machine);
    const at = steady();
    const before = last;
    last = { cpuSeconds, at, kills };
    const spent = before?.cpuSeconds == null || cpuSeconds === null ? null : cpuSeconds - before.cpuSeconds;
    const cpuUsed =
      spent === null || spent < 0 || at <= (before?.at ?? at)
        ? null
        : spent / ((at - (before?.at ?? at)) / 1000);
    const newKills = kills === null ? null : Math.max(0, kills - (before?.kills ?? kills));
    return { ...held, cpuUsed, newKills };
  };
}
