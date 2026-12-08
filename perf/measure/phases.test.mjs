import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RUNNABLE } from "./k6.mjs";
import {
  createRun,
  exitCode,
  guarded,
  phase,
  phaseAfter,
  SUITE_MINUTES,
  wholeRunMinutes,
} from "./phases.mjs";

const workflow = readFileSync(new URL("../../.github/workflows/measure.yml", import.meta.url), "utf8");
// The step timeout of the full scale, as the workflow states it.
const FULL_STEP_MINUTES = Number(/\|\| \(inputs\.scale == 'full' && (\d+) \|\|/.exec(workflow)?.[1]);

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

test("the capacity suite's phase minutes sum under the workflow's step timeout, counting only the scenarios that run", () => {
  const alone = RUNNABLE.length;
  assert.equal(wholeRunMinutes(SUITE_MINUTES.capacity.full, alone), 280);
  assert.ok(wholeRunMinutes(SUITE_MINUTES.capacity.full, alone) < FULL_STEP_MINUTES);
  assert.equal(
    wholeRunMinutes(SUITE_MINUTES.capacity.full, alone + 1) -
      wholeRunMinutes(SUITE_MINUTES.capacity.full, alone),
    SUITE_MINUTES.capacity.full.k6,
  );
});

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
