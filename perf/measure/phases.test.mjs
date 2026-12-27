import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RUNNABLE } from "./k6.mjs";
import {
  CALIBRATION_WORST_MINUTES,
  calibrationWorstMinutes,
  createRun,
  exitCode,
  failedRow,
  guarded,
  phase,
  phaseAfter,
  SUITE_MINUTES,
  wholeMinutes,
  wholeRunMinutes,
} from "./phases.mjs";

const workflow = readFileSync(new URL("../../.github/workflows/measure.yml", import.meta.url), "utf8");
// The step timeout of each suite and scale, as the workflow states it.
// The step's expression names a suite and then its two limits, `(inputs.scale == 'full' && <full> || <smoke>)`; the last
// pair has no suite and is the soak's, which is also what a scheduled run with no inputs takes.
const limitsOf = (suite) =>
  new RegExp(
    `${suite ? `inputs\\.suite == '${suite}' && ` : ""}\\(inputs\\.scale == '(?:full|smoke)' && (\\d+) \\|\\| (\\d+)\\)`,
  ).exec(workflow);
const stepLimits = (suite) => {
  const found = limitsOf(suite);
  return found ? { full: Number(found[1]), smoke: Number(found[2]) } : undefined;
};
const STEP_MINUTES = {
  capacity: stepLimits("capacity"),
  guarantees: stepLimits("guarantees"),
  scale: stepLimits("scale"),
  "stress-a": stepLimits("stress-a"),
  "stress-b": stepLimits("stress-b"),
  "stress-c": stepLimits("stress-c"),
  "stress-d": stepLimits("stress-d"),
  "stress-e": stepLimits("stress-e"),
  "stress-f": stepLimits("stress-f"),
  pages: stepLimits("pages"),
  soak: (() => {
    const found = /\(inputs\.scale == 'smoke' && (\d+) \|\| (\d+)\)/.exec(workflow);
    return found ? { smoke: Number(found[1]), full: Number(found[2]) } : undefined;
  })(),
};
const FULL_STEP_MINUTES = STEP_MINUTES.capacity?.full;

// The stack file reads TypeScript imports without an extension, which the baseline helpers' loader hook resolves.
await import("../baseline/api-latency.mjs");
const { composeFiles } = await import("../../e2e/support/stack.ts");

test("the stack takes one more compose file only when the run names it, after the two it always uses", () => {
  const always = ["-f", "docker/compose.yml", "-f", "e2e/support/compose.e2e.yml"];
  assert.deepEqual(composeFiles(""), always);
  assert.deepEqual(composeFiles("perf/measure/compose.measure.yml"), [
    ...always,
    "-f",
    "perf/measure/compose.measure.yml",
  ]);
});

test("a run that names several compose files, with commas, takes each in the order named", () => {
  assert.deepEqual(composeFiles("one.yml,two.yml").slice(-4), ["-f", "one.yml", "-f", "two.yml"]);
});

test("the capacity suite's phase minutes sum under the workflow's step timeout, counting only the scenarios that run", () => {
  const alone = RUNNABLE.length;
  assert.equal(wholeRunMinutes(SUITE_MINUTES.capacity.full, alone), 270);
  assert.deepEqual([SUITE_MINUTES.capacity.full.writes, SUITE_MINUTES.capacity.smoke.writes], [15, 5]);
  assert.equal(SUITE_MINUTES.capacity.full.web, undefined, "the pages are a suite of their own");
  assert.ok(wholeRunMinutes(SUITE_MINUTES.capacity.full, alone) < FULL_STEP_MINUTES);
  assert.ok(SUITE_MINUTES.capacity.smoke.writeBurst > 0, "the write burst has time at the smoke scale too");
  assert.ok(wholeRunMinutes(SUITE_MINUTES.capacity.smoke, alone) < STEP_MINUTES.capacity.smoke);
  assert.equal(
    wholeRunMinutes(SUITE_MINUTES.capacity.full, alone + 1) -
      wholeRunMinutes(SUITE_MINUTES.capacity.full, alone),
    SUITE_MINUTES.capacity.full.k6,
  );
});

test("a calibration candidate costs its hold plus 30 s for k6, eight candidates at the worst", () => {
  assert.equal(calibrationWorstMinutes(30), CALIBRATION_WORST_MINUTES);
  assert.equal(calibrationWorstMinutes(30), 8);
  assert.equal(calibrationWorstMinutes(180), 28);
  assert.equal(SUITE_MINUTES.guarantees.full.recovery, 25 + calibrationWorstMinutes(180));
  assert.equal(SUITE_MINUTES.guarantees.smoke.recovery, 8 + calibrationWorstMinutes(30));
});

test("the soak suite's budgets are its run, its rate calibration at the worst and the k6 start, and sum to the whole run", () => {
  const { full, smoke } = SUITE_MINUTES.soak;
  assert.deepEqual(full, { setup: 25, calibrate: CALIBRATION_WORST_MINUTES, soak: 120 + 5 });
  assert.deepEqual(smoke, { setup: 15, calibrate: CALIBRATION_WORST_MINUTES, soak: 3 + 5 });
  assert.equal(wholeMinutes("soak", full), 163);
  assert.equal(wholeMinutes("soak", smoke), 36);
});

test("the scale suite's budgets are its four phases and the calibration at the worst, and sum to the whole run", () => {
  const { full, smoke } = SUITE_MINUTES.scale;
  assert.deepEqual(full, {
    setup: 25,
    calibrate: CALIBRATION_WORST_MINUTES,
    webLarge: 30,
    streams: 30,
    neighbour: 20,
  });
  assert.deepEqual(smoke, {
    setup: 15,
    calibrate: CALIBRATION_WORST_MINUTES,
    webLarge: 10,
    streams: 10,
    neighbour: 8,
  });
  assert.equal(wholeMinutes("scale", full), 118);
  assert.equal(wholeMinutes("scale", smoke), 56);
});

test("the pages suite is one job's stack and its pages, one language at one width", () => {
  const { full, smoke } = SUITE_MINUTES.pages;
  assert.deepEqual(full, { setup: 25, web: 90 });
  assert.deepEqual(smoke, { setup: 15, web: 10 });
  assert.equal(wholeMinutes("pages", full), 120);
  assert.equal(wholeMinutes("pages", smoke), 30);
});

test("the large-database suite's budgets leave room to plant its rows and purge them", () => {
  const { full, smoke } = SUITE_MINUTES["stress-d"];
  assert.deepEqual(full, { setup: 25, case11: 27, case16: 15, case17: 180 });
  assert.deepEqual(smoke, { setup: 15, case11: 27, case16: 13, case17: 38 });
});

test("the limited suite has a budget for the full disks and for the large uploads", () => {
  const { full, smoke } = SUITE_MINUTES["stress-e"];
  assert.deepEqual(full, { setup: 25, case9: 18, case12: 38 });
  assert.deepEqual(smoke, { setup: 15, case9: 18, case12: 38 });
});

test("the fault suite gives each of its seven cases a budget, the same at both scales", () => {
  const { full, smoke } = SUITE_MINUTES["stress-f"];
  assert.deepEqual(
    Object.keys(full).slice(1),
    [1, 2, 3, 4, 5, 6, 7].map((n) => `caseF${n}`),
  );
  assert.deepEqual({ ...smoke, setup: full.setup }, full);
});

// Each suite's step timeout must outlast the suite at every phase's limit: a phase budget raised past it would be cut by
// the runner, not by the run's own deadline, and lose the summary.
for (const suite of Object.keys(SUITE_MINUTES)) {
  for (const scale of ["smoke", "full"]) {
    test(`the workflow's step timeout for ${suite} at ${scale} exceeds the suite's whole run`, () => {
      const whole = wholeMinutes(suite, SUITE_MINUTES[suite][scale], RUNNABLE.length);
      assert.ok(
        STEP_MINUTES?.[suite]?.[scale] > whole,
        `${suite} ${scale}: ${STEP_MINUTES?.[suite]?.[scale]} <= ${whole}`,
      );
    });
  }
}

function newRun(extra = {}) {
  const out = mkdtempSync(join(tmpdir(), "measure-phases-"));
  const run = createRun({
    ...extra,
    scale: {},
    out,
    disk: ".",
    freeGiB: () => 100,
    build: (one) => ({ phases: one.phases }),
  });
  const summary = () => JSON.parse(readFileSync(join(out, "summary.json"), "utf8"));
  return { run, summary, done: () => rmSync(out, { recursive: true, force: true }) };
}

test("a phase whose work never ends is cut at its deadline, marked incomplete and the next phase still runs", async () => {
  const { run, summary, done } = newRun();
  try {
    await phase(run, "stuck", 0.001, () => new Promise(() => undefined));
    await phase(run, "next", 1, async () => undefined);
    assert.deepEqual(
      run.phases.map((one) => [one.name, one.status]),
      [
        ["stuck", "incomplete"],
        ["next", "complete"],
      ],
    );
    assert.match(run.phases[0].note, /deadline/);
    assert.equal(summary().phases.length, 2);
  } finally {
    done();
  }
});

test("work that is not async is a phase too: its result is kept and its throw is a failed phase", async () => {
  const { run, done } = newRun();
  try {
    assert.deepEqual(await phase(run, "sync-ok", 1, () => ({ value: 1 })), { value: 1 });
    await phase(run, "sync-throws", 1, () => {
      throw new Error("plain throw");
    });
    assert.deepEqual(
      run.phases.map((one) => [one.name, one.status, one.note]),
      [
        ["sync-ok", "complete", null],
        ["sync-throws", "failed", "plain throw"],
      ],
    );
  } finally {
    done();
  }
});

test("a phase that throws leaves a failed row naming it, so a reader of the rows sees it fail", async () => {
  const { run, done } = newRun();
  try {
    await phase(run, "streams", 1, async () => {
      throw new Error("the stream did not open");
    });
    await phase(run, "soak", 1, async () => undefined);
    assert.deepEqual(
      run.rows.map((one) => [one.name, one.pass, one.note]),
      [["streams failed", false, "the stream did not open"]],
    );
  } finally {
    done();
  }
});

test("a phase that already left its own failed row is not given a second one", async () => {
  const { run, done } = newRun();
  try {
    await phase(run, "neighbour", 1, async () => {
      run.rows.push(failedRow("neighbour", "the second run failed"));
      throw new Error("the second run failed");
    });
    assert.equal(run.rows.length, 1);
    assert.equal(run.rows[0].note, "the second run failed");
  } finally {
    done();
  }
});

// A command's error names the command first and its cause last, so a long one keeps both ends.
test("a long failure is noted by its beginning and its end", async () => {
  const { run, done } = newRun();
  const message = `docker compose up exited 1: ${"Container started | ".repeat(40)}invalid size: '-1'`;
  const fail = async () => {
    throw new Error(message);
  };
  try {
    await phase(run, "setup", 1, fail);
    await guarded(run, fail).catch(() => undefined);
    for (const note of [run.phases[0].note, run.rows[0].note, run.failed]) {
      assert.equal(note.length, 300);
      assert.match(note, /^docker compose up exited 1: .* … .*invalid size: '-1'$/);
    }
  } finally {
    done();
  }
});

test("a phase that is cut at its deadline or skipped leaves no failed row, which only a throw does", async () => {
  const { run, done } = newRun();
  try {
    await phase(run, "stuck", 0.001, () => new Promise(() => undefined));
    await phaseAfter(run, "setup", "approval", 1, async () => undefined);
    assert.deepEqual(run.rows, []);
  } finally {
    done();
  }
});

test("a phase that needs the setup is skipped, with the reason, when the setup did not complete", async () => {
  const { run, done } = newRun();
  try {
    await phase(run, "setup", 1, async () => {
      throw new Error("the database did not come up");
    });
    let started = false;
    await phaseAfter(run, "setup", "approval", 1, async () => {
      started = true;
    });
    assert.equal(started, false);
    assert.deepEqual(
      run.phases.map((one) => [one.name, one.status, one.note]),
      [
        ["setup", "failed", "the database did not come up"],
        ["approval", "skipped", "setup did not complete"],
      ],
    );
  } finally {
    done();
  }
});

test("the run's own deadline is the minutes it was given, not a fixed one", () => {
  const { run, done } = newRun({ minutes: 5 });
  try {
    assert.ok(run.deadline - Date.now() <= 5 * 60_000);
  } finally {
    done();
  }
});

test("the exit code is 1 when a phase failed or the run threw, and 0 otherwise", async () => {
  const { run, done } = newRun();
  try {
    await phase(run, "ok", 1, async () => undefined);
    await phase(run, "cut", 0.001, () => new Promise(() => undefined));
    assert.equal(exitCode(run), 0);
    await phase(run, "bad", 1, async () => {
      throw new Error("x");
    });
    assert.equal(exitCode(run), 1);
    run.phases.pop();
    run.failed = "threw";
    assert.equal(exitCode(run), 1);
  } finally {
    done();
  }
});

test("a phase that needs the setup runs when the setup completed", async () => {
  const { run, done } = newRun();
  try {
    await phase(run, "setup", 1, async () => undefined);
    await phaseAfter(run, "setup", "approval", 1, async () => undefined);
    assert.equal(run.phases[1].status, "complete");
  } finally {
    done();
  }
});

test("a summary is on disk after each phase, before the next one starts", async () => {
  const { run, summary, done } = newRun();
  try {
    let seenInSecond = null;
    await phase(run, "first", 1, async () => undefined);
    await phase(run, "second", 1, async () => {
      seenInSecond = summary().phases.map((one) => one.name);
    });
    assert.deepEqual(seenInSecond, ["first"]);
  } finally {
    done();
  }
});

test("a throw in the run still leaves a summary that names the failure, and the error goes on", async () => {
  const { run, summary, done } = newRun();
  try {
    await assert.rejects(
      guarded(run, async () => {
        await phase(run, "ok", 1, async () => undefined);
        throw new Error("the stack did not start");
      }),
      /did not start/,
    );
    assert.equal(summary().failed, "the stack did not start");
    assert.equal(summary().phases.length, 1);
  } finally {
    done();
  }
});

test("a run that ends well writes a summary with no failure", async () => {
  const { run, summary, done } = newRun();
  try {
    await guarded(run, async () => undefined);
    assert.equal(summary().failed, null);
  } finally {
    done();
  }
});
