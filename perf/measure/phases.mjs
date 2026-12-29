// The phase runner of the measurement run: a deadline for each phase, a disk floor, and a summary written after every phase.
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { halvedRate, RATE_FLOOR } from "./k6.mjs";
import { brokenRows, machineSaid, slowRows } from "./summary.mjs";

const GLOBAL_MINUTES = 330;
export const TEARDOWN_MINUTES = 5;

const triesFrom = (rate) => (rate <= RATE_FLOOR ? 1 : 1 + triesFrom(halvedRate(rate)));

// The recovery rate calibration at its worst: from 40 a second, more than the workflow starts from, it halves down to the
// floor, and each try is a hold plus up to 30 s for the k6 container to start and write its result. The soak and the scale
// hold 30 s; the recovery holds as long as its run does before the kill.
export const calibrationWorstMinutes = (holdSeconds) => (triesFrom(40) * (holdSeconds + 30)) / 60;
export const CALIBRATION_WORST_MINUTES = calibrationWorstMinutes(30);

// Minutes each phase may take; `k6` is for each scenario run alone and `mixed` for the run of all together. A smoke run
// only proves the workflow, so its limits are short. The approval measurement starts its own stack, schedules posts ten
// minutes ahead and waits for them to be sent, so even a smoke run needs the stack start plus about fifteen minutes.
export const SUITE_MINUTES = {
  capacity: {
    full: {
      setup: 25,
      api: 25,
      writes: 15,
      volume: 60,
      writeBurst: 10,
      k6: 15,
      mixed: 25,
      profile: 20,
      approval: 30,
    },
    smoke: {
      setup: 15,
      api: 5,
      writes: 5,
      volume: 10,
      writeBurst: 4,
      k6: 3,
      mixed: 3,
      profile: 0,
      approval: 30,
    },
  },
  // The screens in a real browser. Each of its four jobs has a stack of its own and takes one language at one width: every
  // screen three times, about 20 s a screen on the phone's profile.
  pages: {
    full: { setup: 25, web: 90 },
    smoke: { setup: 15, web: 10 },
  },
  // The due-time burst, recovery under load and a failing provider, one stack with the API and the worker split. The
  // recovery limit is the run itself (smoke 8, full 25) plus the calibration's worst case at the hold before the kill.
  guarantees: {
    full: { setup: 25, burst: 30, recovery: 25 + calibrationWorstMinutes(180), fault: 15 },
    smoke: { setup: 15, burst: 8, recovery: 8 + calibrationWorstMinutes(30), fault: 6 },
  },
  // Steady mixed load: the rate calibration at its worst, then the run (smoke 3 minutes, full 2 hours) and 5 minutes for k6
  // to start and write its result.
  soak: {
    full: { setup: 25, calibrate: CALIBRATION_WORST_MINUTES, soak: 120 + 5 },
    smoke: { setup: 15, calibrate: CALIBRATION_WORST_MINUTES, soak: 3 + 5 },
  },
  // The front end with large data, many open event streams and a noisy neighbour; the neighbour's rate is found by the
  // same calibration as the soak's, so its worst case is budgeted.
  scale: {
    full: { setup: 25, calibrate: CALIBRATION_WORST_MINUTES, webLarge: 30, streams: 30, neighbour: 20 },
    smoke: { setup: 15, calibrate: CALIBRATION_WORST_MINUTES, webLarge: 10, streams: 10, neighbour: 8 },
  },
  // The stress cases on two copies of the API and two workers. A case takes the same time at both scales; only the
  // undisturbed pass is shorter in a smoke run. A case's limit is its load at its longest, then the queue's drain
  // (5 minutes), k6's start and end (1) and the wind-down it is told to stop for (2). Each load after another case's also
  // waits up to 10 minutes for that case's queue.
  "stress-a": {
    full: { setup: 25, two: 18, case1: 22, case2: 48, case18: 4, case10: 19 },
    smoke: { setup: 15, two: 9, case1: 22, case2: 48, case18: 4, case10: 19 },
  },
  // The stress cases with a fault proxy in the way. Case 4 runs twice, with one copy of each and with two.
  "stress-b": {
    full: { setup: 25, case3: 39, case4: 48, case13: 24, case5: 32 },
    smoke: { setup: 15, case3: 39, case4: 48, case13: 24, case5: 32 },
  },
  // The stress cases on the base stack: floods, a spike, slow connections, calls past a limit and many users.
  "stress-c": {
    full: { setup: 25, case6: 10, case7: 17, case18: 6, case8: 23, case14: 18, case15: 16 },
    smoke: { setup: 15, case6: 10, case7: 17, case18: 6, case8: 23, case14: 18, case15: 16 },
  },
  // The stress cases on a large database. Case 17's full run plants 1.1 million posts (40 minutes) and the expired rows
  // of five tables, and gives each of its three purges 40.
  "stress-d": {
    full: { setup: 25, case11: 27, case16: 15, case17: 180 },
    smoke: { setup: 15, case11: 27, case16: 13, case17: 38 },
  },
  // The stress cases with limited disks, memory and processor. Case 9 is its load, the queue's drain and the wind-down;
  // case 12 waits for the queue, for its video and for two passes of at most 10 minutes each.
  "stress-e": {
    full: { setup: 25, case9: 18, case12: 38 },
    smoke: { setup: 15, case9: 18, case12: 38 },
  },
  // The cases that each prove one fault, on one worker: each is its load at its longest, then the queue's drain and the
  // wind-down.
  "stress-f": {
    full: { setup: 25, caseF1: 16, caseF2: 40, caseF3: 36, caseF4: 28, caseF5: 31, caseF6: 26, caseF7: 25 },
    smoke: { setup: 15, caseF1: 16, caseF2: 40, caseF3: 36, caseF4: 28, caseF5: 31, caseF6: 26, caseF7: 25 },
  },
};

/** The guarantees suite with every phase at its limit and the teardown. */
export const wholeGuaranteesMinutes = (minutes) =>
  minutes.setup + minutes.burst + minutes.recovery + minutes.fault + TEARDOWN_MINUTES;

/** Every phase at its limit, the approval child and the teardown: nothing legitimate runs longer. `alone` counts the scenarios that run. */
export const wholeRunMinutes = (minutes, alone) =>
  minutes.setup +
  minutes.api +
  minutes.writes +
  minutes.volume +
  minutes.writeBurst +
  minutes.k6 * alone +
  minutes.mixed +
  minutes.approval +
  TEARDOWN_MINUTES;

/** Every phase of the suite at its limit and the teardown; `alone` counts the capacity scenarios that run. */
export function wholeMinutes(suite, minutes, alone = 0) {
  if (suite === "capacity") return wholeRunMinutes(minutes, alone);
  if (suite === "guarantees") return wholeGuaranteesMinutes(minutes);
  return Object.values(minutes).reduce((sum, one) => sum + one, TEARDOWN_MINUTES);
}
const DISK_FLOOR_GIB = 3;

/**
 * `build(run)` answers the summary object from the run's state; `freeGiB(path)` reads the free disk. Both are the caller's,
 * so this file needs neither a stack nor a disk to be tested.
 */
export function createRun({ scale, out, disk, freeGiB, build, minutes = GLOBAL_MINUTES }) {
  const run = {
    scale,
    out,
    disk,
    freeGiB,
    deadline: Date.now() + minutes * 60_000,
    phases: [],
    rows: [],
    breakpoints: {},
    statements: [],
    sampled: {},
    planting: { rows: 0, seconds: 0 },
    audit: null,
    bottleneck: null,
    failed: null,
    write: (name, value) => writeFileSync(join(out, name), `${JSON.stringify(value, null, 2)}\n`),
  };
  run.flush = () => run.write("summary.json", { ...build(run), failed: run.failed });
  return run;
}

export const LATE = Symbol("late");

// The work may ignore its deadline, so its caller stops waiting for it. Work that ends later is not waited for, and an
// error it raises after that is the work's own and is dropped: the lateness is what gets recorded.
export async function withinDeadline(working, deadline) {
  let timer;
  const late = new Promise((done) => {
    timer = setTimeout(() => done(LATE), Math.max(0, deadline - Date.now()));
  });
  working.catch(() => undefined);
  try {
    return await Promise.race([working, late]);
  } finally {
    clearTimeout(timer);
  }
}

const NOTE_CHARS = 300;
const NOTE_HEAD_CHARS = 100;
const CUT = " … ";

// A command's error names the command first and its cause last, so a long text loses its middle.
const bounded = (value) => {
  const text = String(value);
  if (text.length <= NOTE_CHARS) return text;
  return `${text.slice(0, NOTE_HEAD_CHARS)}${CUT}${text.slice(NOTE_HEAD_CHARS + CUT.length - NOTE_CHARS)}`;
};

/** The row of a phase that failed, tagged with the phase so one that already left its own is not given a second. */
export const failedRow = (phaseName, note) => ({
  name: `${phaseName} failed`,
  value: null,
  pass: false,
  note: bounded(note),
  phase: phaseName,
});

export async function phase(run, name, minutes, work) {
  const began = Date.now();
  const deadline = Math.min(run.deadline, began + minutes * 60_000);
  const record = (status, note = null) =>
    run.phases.push({
      name,
      status,
      note,
      seconds: Math.round((Date.now() - began) / 1000),
      minutesAllowed: minutes,
    });
  const free = run.freeGiB(run.disk);
  if (free < DISK_FLOOR_GIB || began >= run.deadline) {
    record(
      "incomplete",
      began >= run.deadline
        ? "the run's deadline had passed"
        : `${free} GiB free is under the ${DISK_FLOOR_GIB} GiB floor`,
    );
    run.flush();
    return null;
  }
  try {
    run.phaseDeadline = deadline;
    // An async wrapper, so work that is not async still gives a promise and a throw in it is a failed phase.
    const result = await withinDeadline((async () => work({ deadline }))(), deadline);
    if (result === LATE) {
      record("incomplete", "the phase deadline passed before its work ended");
      return null;
    }
    record(result?.incomplete ? "incomplete" : "complete", result?.incomplete ?? null);
    return result;
  } catch (error) {
    process.stderr.write(`${name} failed: ${error.message}\n`);
    record("failed", bounded(error.message));
    if (!run.rows.some((one) => one.phase === name)) run.rows.push(failedRow(name, error.message));
    return null;
  } finally {
    run.flush();
  }
}

export const markSkipped = (run, name, minutes, note) => {
  run.phases.push({ name, status: "skipped", note, seconds: 0, minutesAllowed: minutes });
  run.flush();
};

/** Like `phase`, but only when the phase `needs` completed; otherwise the phase is recorded as skipped. */
export async function phaseAfter(run, needs, name, minutes, work) {
  if (run.phases.find((one) => one.name === needs)?.status !== "complete") {
    markSkipped(run, name, minutes, `${needs} did not complete`);
    return null;
  }
  return phase(run, name, minutes, work);
}

/** The process's exit code: 1 when the run threw or a phase failed, so a run that measured nothing is never green. */
export const exitCode = (run) => (run.failed || run.phases.some((one) => one.status === "failed") ? 1 : 0);

const barred = (one) => `${one.name} ${one.value} ${one.unit ?? ""} (bar ${one.limit ?? "none"})`;

const unjudged = (run) => [
  ...run.phases
    .filter((one) => one.status === "skipped" || one.status === "incomplete")
    .map((one) => `${one.name} (${one.status})`),
  ...run.rows.filter((one) => one.notRun).map((one) => `${one.name} (${one.notRun})`),
];

const missedFindings = (rows) => rows.filter((one) => one.warns && one.finding && !one.notRun && !one.pass);

function verdicts(run) {
  const broken = brokenRows(run.rows).map((one) => one.name);
  // A run that failed has judged nothing to the end, so it never reads "held".
  const left = [...(run.failed ? [run.failed] : []), ...unjudged(run)];
  const notJudged = left.length > 0 ? [`not judged: ${left.join(", ")}`] : [];
  const guarantees = [...(broken.length > 0 ? [`broken: ${broken.join(", ")}`] : []), ...notJudged];
  const slow = slowRows(run.rows).map(barred);
  const findings = missedFindings(run.rows);
  return {
    warnings: [
      ...broken.map((name) => `broken guarantee: ${name}`),
      ...findings.map((one) => `missed finding: ${one.name}`),
    ],
    lines: [
      `guarantees: ${guarantees.length > 0 ? guarantees.join("; ") : "held"}`,
      `speeds: ${slow.length > 0 ? `slow: ${slow.join("; ")}` : "none slow"}`,
      ...(findings.length > 0 ? [`findings missed: ${findings.map(barred).join("; ")}`] : []),
      `machine: ${machineSaid(run.planting)}`,
    ],
  };
}

/**
 * The run's two verdicts and the machine's own speed, in the log and the job summary. A broken guarantee or a missed
 * warning finding in a run that stays green is also a warning of the workflow.
 */
export function report(run, env = process.env, log = console.log) {
  const { warnings, lines } = verdicts(run);
  for (const line of lines) log(line);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${lines.join("\n\n")}\n`);
  if (exitCode(run) === 0) for (const warning of warnings) log(`::warning::${warning}`);
}

/** The watchdog's end of a run: what it holds is written and judged before the process is ended. */
export function outOfTime(run, env, log) {
  run.failed = "the run did not end within its limit";
  run.flush();
  report(run, env, log);
}

/**
 * The whole of a run: `stack(world)` runs the phases that need the stack, counting its planting on the run, then
 * `approval` (`minutes` and `measure`, or none) adds its rows, and the verdicts are printed however it went.
 */
export async function conduct(run, { stack, approval, env, log = console.log }) {
  const world = { planting: run.planting };
  await guarded(run, async () => {
    await stack(world);
    if (approval)
      await phaseAfter(run, "setup", "approval", approval.minutes, async (limits) => {
        run.rows.push(...(await approval.measure(limits)).rows);
      });
  }).catch((error) => log(`the run failed: ${error.message}`));
  report(run, env, log);
}

/** Runs `body`; the summary is written whether it returns or throws, with the failure named on it. */
export async function guarded(run, body) {
  try {
    await body();
  } catch (error) {
    run.failed = bounded(error.message);
    throw error;
  } finally {
    run.flush();
  }
}
