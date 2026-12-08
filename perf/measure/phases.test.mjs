import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createRun, guarded, phase } from "./phases.mjs";

function newRun() {
  const out = mkdtempSync(join(tmpdir(), "measure-phases-"));
  const run = createRun({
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
