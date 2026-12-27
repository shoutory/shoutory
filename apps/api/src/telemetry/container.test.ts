import { describe, expect, it } from "vitest";
import { createContainerSampler } from "./container.js";

const MiB = 1024 * 1024;
const MACHINE = 8192 * MiB;
type Files = Record<string, string | undefined>;

const v2 = (over: Files = {}): Files => ({
  "memory.current": `${300 * MiB}\n`,
  "memory.stat": `anon 1\ninactive_file ${100 * MiB}\nactive_file 2\n`,
  "memory.max": `${512 * MiB}\n`,
  "memory.events": "low 0\noom 3\noom_kill 2\n",
  "cpu.stat": "usage_usec 5000000\nuser_usec 1\n",
  "cpu.max": "150000 100000\n",
  "cpuset.cpus.effective": "0-3\n",
  ...over,
});

const v1 = (over: Files = {}): Files => ({
  "memory/memory.usage_in_bytes": `${300 * MiB}\n`,
  "memory/memory.stat": `inactive_file 1\ntotal_inactive_file ${100 * MiB}\n`,
  "memory/memory.limit_in_bytes": `${512 * MiB}\n`,
  "memory/memory.oom_control": "oom_kill_disable 0\nunder_oom 0\noom_kill 2\n",
  "cpuacct/cpuacct.usage": "5000000000\n",
  "cpu/cpu.cfs_quota_us": "150000\n",
  "cpu/cpu.cfs_period_us": "100000\n",
  "cpuset/cpuset.effective_cpus": "0-3\n",
  ...over,
});

const mountedAt = (root: string) => `30 25 0:26 ${root} /sys/fs/cgroup/memory ro - cgroup cgroup rw,memory\n`;

// A sampler over files the test changes between samples, one second apart.
function samplerOf(files: Files, mounts = mountedAt("/docker/abc")) {
  let at = 0;
  return createContainerSampler({
    machine: MACHINE,
    steady: () => {
      at += 1000;
      return at;
    },
    read: async (path) =>
      path === "/proc/self/mountinfo" ? mounts : files[path.replace("/sys/fs/cgroup/", "")],
  });
}

const limited = { cpuAllowed: 1.5, memUsed: 200 * MiB, memLimit: 512 * MiB };
const nothing = { cpuUsed: null, cpuAllowed: null, memUsed: null, memLimit: null, newKills: null };

describe("the figures of a container", () => {
  it.each([
    ["version 2 with limits", v2(), limited],
    [
      "version 2 with no limit",
      v2({ "memory.max": "max\n", "cpu.max": "max 100000\n" }),
      { ...limited, cpuAllowed: 4, memLimit: null },
    ],
    [
      "a processor set under the quota",
      v2({ "cpuset.cpus.effective": "2\n" }),
      { ...limited, cpuAllowed: 1 },
    ],
    [
      "a set of two ranges",
      v2({ "cpu.max": "max 100000\n", "cpuset.cpus.effective": "0-1,4-6\n" }),
      { ...limited, cpuAllowed: 5 },
    ],
    ["no quota file", v2({ "cpu.max": undefined }), { ...limited, cpuAllowed: 4 }],
    ["a quota not understood", v2({ "cpu.max": "lots\n" }), { ...limited, cpuAllowed: null }],
    ["no memory statistics", v2({ "memory.stat": undefined }), { ...limited, memUsed: null }],
    ["a limit not understood", v2({ "memory.max": "?\n" }), { ...limited, memLimit: null }],
    ["version 1 with limits", v1(), limited],
    [
      "version 1 with no limit",
      v1({ "memory/memory.limit_in_bytes": "9223372036854771712\n", "cpu/cpu.cfs_quota_us": "-1\n" }),
      { ...limited, cpuAllowed: 4, memLimit: null },
    ],
  ])("are read from %s", async (_name, files, expected) => {
    const sample = samplerOf(files);
    expect(await sample()).toEqual({ ...expected, cpuUsed: null, newKills: 0 });
  });

  it.each([
    ["version 1 in the host's own group", v1(), mountedAt("/")],
    ["neither layout", v2({ "memory.current": undefined }), ""],
  ])("are not available from %s", async (_name, files, mounts) => {
    const sample = samplerOf(files, mounts);
    await sample();
    expect(await sample()).toEqual(nothing);
  });

  it.each([
    ["version 2", v2(), { "cpu.stat": "usage_usec 5500000\n", "memory.events": "oom_kill 5\n" }],
    [
      "version 1",
      v1(),
      { "cpuacct/cpuacct.usage": "5500000000\n", "memory/memory.oom_control": "oom_kill 5\n" },
    ],
  ])("count processor time and kills since the last sample, in %s", async (_name, files, later) => {
    const sample = samplerOf(files);
    await sample();
    Object.assign(files, later);
    expect(await sample()).toEqual({ ...limited, cpuUsed: 0.5, newKills: 3 });
    expect(await sample()).toEqual({ ...limited, cpuUsed: 0, newKills: 0 });
  });
});

describe("a figure that cannot be read", () => {
  it.each([
    ["a file that is not there is expected", "ENOENT", 0],
    ["any other read error is logged", "EACCES", 1],
  ])("%s", async (_name, code, lines) => {
    const warned: object[] = [];
    const sample = createContainerSampler({
      logger: { warn: (fields) => warned.push(fields) },
      read: async (path) => {
        if (path.endsWith("memory.current")) throw Object.assign(new Error("unreadable"), { code });
        return undefined;
      },
    });
    expect(await sample()).toEqual(nothing);
    expect(warned).toHaveLength(lines);
  });

  it("names a file once, and again only after it could be read in between", async () => {
    let denied = true;
    const warned: object[] = [];
    const sample = createContainerSampler({
      logger: { warn: (fields) => warned.push(fields) },
      read: async (path) => {
        if (!path.endsWith("memory.current") || !denied) return undefined;
        throw Object.assign(new Error("unreadable"), { code: "EACCES" });
      },
    });
    await sample();
    await sample();
    expect(warned).toHaveLength(1);
    denied = false;
    await sample();
    denied = true;
    await sample();
    expect(warned).toHaveLength(2);
  });
});
