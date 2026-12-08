// The phase runner of the measurement run: a deadline for each phase, a disk floor, and a summary written after every phase.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const GLOBAL_MINUTES = 330;
export const TEARDOWN_MINUTES = 5;

// The recovery rate calibration at its worst: from the default 40 a second it tries 40, 20, 10, 5, 2 and 1, six candidates,
// each a 30 s hold plus up to 30 s for the k6 container to start and write its result.
const CALIBRATION_WORST_MINUTES = 6;

// Minutes each phase may take; `k6` is for each scenario run alone and `mixed` for the run of all together. A smoke run
// only proves the workflow, so its limits are short. The approval measurement starts its own stack, schedules posts ten
// minutes ahead and waits for them to be sent, so even a smoke run needs the stack start plus about fifteen minutes.
export const SUITE_MINUTES = {
  capacity: {
    full: { setup: 25, api: 25, web: 35, volume: 60, k6: 15, mixed: 25, profile: 20, approval: 30 },
    smoke: { setup: 15, api: 5, web: 10, volume: 10, k6: 3, mixed: 3, profile: 0, approval: 30 },
  },
  // The due-time burst, recovery under load and a failing provider, one stack with the API and the worker split. The
  // recovery limit is the run itself (smoke 8, full 25) plus the calibration's worst case.
  guarantees: {
    full: { setup: 25, burst: 30, recovery: 25 + CALIBRATION_WORST_MINUTES, fault: 15 },
    smoke: { setup: 15, burst: 8, recovery: 8 + CALIBRATION_WORST_MINUTES, fault: 6 },
  },
};

/** The guarantees suite with every phase at its limit and the teardown. */
export const wholeGuaranteesMinutes = (minutes) =>
  minutes.setup + minutes.burst + minutes.recovery + minutes.fault + TEARDOWN_MINUTES;

/** Every phase at its limit, the approval child and the teardown: nothing legitimate runs longer. `alone` counts the scenarios that run. */
export const wholeRunMinutes = (minutes, alone) =>
  minutes.setup +
  minutes.api +
  minutes.web +
  minutes.volume +
  minutes.k6 * alone +
  minutes.mixed +
  minutes.approval +
  TEARDOWN_MINUTES;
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
    bottleneck: null,
    failed: null,
    write: (name, value) => writeFileSync(join(out, name), `${JSON.stringify(value, null, 2)}\n`),
  };
  run.flush = () => run.write("summary.json", { ...build(run), failed: run.failed });
  return run;
}

const LATE = Symbol("late");

// The work may ignore its deadline, so the phase stops waiting for it. Work that ends later is not waited for, and an
// error it raises after that is the work's own and is dropped: the phase is already recorded.
async function withinDeadline(working, deadline) {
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
    record("failed", String(error.message).slice(0, 300));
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

/** Runs `body`; the summary is written whether it returns or throws, with the failure named on it. */
export async function guarded(run, body) {
  try {
    await body();
  } catch (error) {
    run.failed = String(error.message).slice(0, 300);
    throw error;
  } finally {
    run.flush();
  }
}
