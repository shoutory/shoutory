import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as receipts from "../../../../scripts/receipts.mjs";
import { checkedRun, owedReceipts } from "../../../../scripts/verify.mjs";

const { greenFor, namedFiles, runFiles, withReceipts } = receipts;
const RECEIPTS = fileURLToPath(new URL("../../../../scripts/receipts.mjs", import.meta.url));
const ok = [process.execPath, "-e", ""];
const bad = [process.execPath, "-e", "process.exit(3)"];

// A hook's GIT_DIR must not aim these at the real repository.
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
const who = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
function git(cwd, ...args) {
  const done = spawnSync("git", [...who, ...args], { cwd, env, encoding: "utf8" });
  assert.equal(done.status, 0, done.stderr);
  return done.stdout.trim();
}
function write(cwd, files) {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, name)), { recursive: true });
    writeFileSync(join(cwd, name), content);
  }
}
const commit = (cwd) => {
  git(cwd, "add", "--all");
  git(cwd, "commit", "--quiet", "--no-verify", "--message", "c");
};

/** A committed repository that ignores `.artifacts/`, removed after `body`. */
function inRepository(files, body) {
  const cwd = mkdtempSync(join(tmpdir(), "receipts-"));
  try {
    git(cwd, "init", "--quiet");
    write(cwd, { ".gitignore": ".artifacts/\n", "a.txt": "a", ...files });
    commit(cwd);
    return body(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function lines(cwd) {
  try {
    const text = readFileSync(join(cwd, ".artifacts/receipts.jsonl"), "utf8");
    return text
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}
const treeOf = (cwd) => git(cwd, "rev-parse", "HEAD^{tree}");
const quiet = () => undefined;
const quick = (cwd, during = () => true) =>
  withReceipts({ cwd, kind: "quick", files: [null], log: quiet }, () => {
    const passed = during();
    return () => passed;
  });

test("a run on a clean tree leaves one last line for that tree, green or not", () => {
  for (const passed of [true, false]) {
    inRepository({}, (cwd) => {
      quick(cwd, () => passed);
      assert.deepEqual(lines(cwd).at(-1), { kind: "quick", tree: treeOf(cwd), file: null, ok: passed });
    });
  }
});

test("a tree with an untracked or a changed file writes nothing", () => {
  for (const change of [{ "new.txt": "n" }, { "a.txt": "changed" }]) {
    inRepository({}, (cwd) => {
      write(cwd, change);
      quick(cwd);
      assert.deepEqual(lines(cwd), []);
    });
  }
});

test("a file changed or a commit made during the run leaves no green line", () => {
  for (const [label, during] of [
    ["an edit", (cwd) => write(cwd, { "a.txt": "changed" })],
    ["a new file", (cwd) => write(cwd, { "new.txt": "n" })],
    [
      "a commit",
      (cwd) => {
        write(cwd, { "a.txt": "changed" });
        commit(cwd);
      },
    ],
  ]) {
    inRepository({}, (cwd) => {
      const tree = treeOf(cwd);
      quick(cwd, () => {
        during(cwd);
        return true;
      });
      assert.ok(lines(cwd).length > 0, label);
      for (const line of lines(cwd)) assert.deepEqual([line.tree, line.ok], [tree, false], label);
    });
  }
});

test("a killed run leaves a red line last, over an older green one", () => {
  inRepository({}, (cwd) => {
    quick(cwd);
    const script = `
      import { withReceipts } from ${JSON.stringify(pathToFileURL(RECEIPTS).href)};
      withReceipts({ cwd: ${JSON.stringify(cwd)}, kind: "quick", files: [null] }, () => process.kill(process.pid, "SIGKILL"));
    `;
    const killed = spawnSync(process.execPath, ["--input-type=module", "-e", script], { env });
    assert.notEqual(killed.status, 0);
    assert.equal(lines(cwd).at(-1).ok, false);
  });
});

const NODE_TESTS = {
  "t/pass.test.mjs": 'import { test } from "node:test";\ntest("p", () => {});\n',
  "t/fail.test.mjs": 'import { test } from "node:test";\ntest("f", () => { throw new Error("no"); });\n',
  "t/skip.test.mjs": 'import { test } from "node:test";\ntest("p", () => {});\ntest.skip("s", () => {});\n',
  "t/empty.test.mjs": "\n",
  "t/helper.mjs": "\n",
};

const last = (cwd) => Object.fromEntries(lines(cwd).map((line) => [line.file, line.ok]));

test("named node test files each get a line; a failed, skipped or empty one is not green", () => {
  inRepository(NODE_TESTS, (cwd) => {
    const files = ["t/pass.test.mjs", "t/fail.test.mjs", "t/skip.test.mjs", "t/empty.test.mjs"];
    assert.equal(runFiles(files, { cwd, log: quiet }), 1);
    assert.deepEqual(last(cwd), {
      "t/pass.test.mjs": true,
      "t/fail.test.mjs": false,
      "t/skip.test.mjs": false,
      "t/empty.test.mjs": false,
    });
    assert.ok(lines(cwd).every((line) => line.kind === "test" && line.tree === treeOf(cwd)));
  });
});

const SUITE = (mark) =>
  `import { describe, it, test } from "node:test";\ntest("p", () => {});\ndescribe${mark}("s", () => {\n  it("i", () => {});\n});\n`;
const MARKED = {
  "t/suite-skip.test.mjs": SUITE(".skip"),
  "t/suite-todo.test.mjs": SUITE(".todo"),
  "t/suite-option.test.mjs": SUITE("").replace('"s", ', '"s", { skip: true }, '),
  // A name that spells a directive is escaped by the reporter, so it marks nothing.
  "t/name.test.mjs": 'import { test } from "node:test";\ntest("p # SKIP", () => {});\n',
};

test("a skipped or todo suite, which the summary counts leave out, is not green", () => {
  inRepository(MARKED, (cwd) => {
    runFiles(Object.keys(MARKED), { cwd, log: quiet });
    assert.deepEqual(last(cwd), {
      "t/suite-skip.test.mjs": false,
      "t/suite-todo.test.mjs": false,
      "t/suite-option.test.mjs": false,
      "t/name.test.mjs": true,
    });
  });
});

test("a line of the receipts file that is no JSON is no receipt, and nothing throws", () => {
  inRepository({}, (cwd) => {
    quick(cwd);
    appendFileSync(join(cwd, ".artifacts/receipts.jsonl"), 'torn{"tree":}\n');
    assert.equal(greenFor(cwd, treeOf(cwd), null), true);
  });
});

test("a file named in another letter case is recorded under its true name, or is no file", () => {
  inRepository(NODE_TESTS, (cwd) => {
    const other = "T/Pass.test.mjs";
    if (existsSync(join(cwd, other))) assert.deepEqual(namedFiles([other], cwd), ["t/pass.test.mjs"]);
    else assert.throws(() => namedFiles([other], cwd), /no such file/);
  });
});

test("the tree's state is read only inside the receipts module", () => {
  assert.equal("treeState" in receipts, false);
});

// Stands in for vitest: the report it writes is given to it by the test.
const FAKE_VITEST = `
import { writeFileSync } from "node:fs";
const out = process.argv.find((arg) => arg.startsWith("--outputFile.json=")).split("=")[1];
const passed = [{ status: "passed" }];
const result = (name, status, assertionResults) => ({ name: process.cwd() + "/" + name, status, assertionResults });
writeFileSync(out, JSON.stringify({ testResults: [
  result("s/pass.test.ts", "passed", passed),
  result("s/skip.test.ts", "passed", [{ status: "skipped" }]),
  result("s/twice.test.ts", "passed", passed),
  result("s/twice.test.ts", "failed", [{ status: "failed" }]),
  result("s/other.test.ts", "passed", passed),
] }));
`;

test("named vitest files are green only for the files the report names as wholly passed", () => {
  const names = ["pass", "skip", "twice", "absent"].map((name) => `s/${name}.test.ts`);
  const files = { "fake.mjs": FAKE_VITEST, ...Object.fromEntries(names.map((name) => [name, ""])) };
  inRepository(files, (cwd) => {
    runFiles(names, { cwd, vitest: [process.execPath, "fake.mjs"], log: quiet });
    assert.deepEqual(last(cwd), {
      "s/pass.test.ts": true,
      "s/skip.test.ts": false,
      "s/twice.test.ts": false,
      "s/absent.test.ts": false,
    });
  });
});

test("a vitest run that exits non-zero gets no green line for any of its files", () => {
  const names = ["s/pass.test.ts", "s/twice.test.ts"];
  const fake = `${FAKE_VITEST}process.exit(1);\n`;
  inRepository({ "fake.mjs": fake, [names[0]]: "", [names[1]]: "" }, (cwd) => {
    runFiles(names, { cwd, vitest: [process.execPath, "fake.mjs"], log: quiet });
    assert.deepEqual(last(cwd), { "s/pass.test.ts": false, "s/twice.test.ts": false });
  });
});

test("an integration file without the database is red, and vitest is not started", () => {
  const name = "p/test/integration/a.test.ts";
  inRepository({ [name]: "" }, (cwd) => {
    const said = [];
    const status = runFiles([name], {
      cwd,
      vitest: bad,
      databaseEnv: ["NOT_SET_ANYWHERE"],
      log: (line) => said.push(line),
    });
    assert.equal(status, 1);
    assert.match(said.join("\n"), /NOT_SET_ANYWHERE is not set/);
    assert.deepEqual(last(cwd), { [name]: false });
  });
});

test("only existing test files are named: no flag, filter, helper or browser spec", () => {
  inRepository(NODE_TESTS, (cwd) => {
    assert.deepEqual(namedFiles(["t\\pass.test.mjs", "t/pass.test.mjs"], cwd), ["t/pass.test.mjs"]);
    for (const [args, said] of [
      [[], /names no file/],
      [["t/pass.test.mjs", "-t"], /takes only paths/],
      [["--changed"], /takes only paths/],
      [["t/gone.test.mjs"], /no such file/],
      [["t"], /no such file/],
      [["t/helper.mjs"], /not a test file/],
      [["a.txt"], /not a test file/],
    ]) {
      assert.throws(() => namedFiles(args, cwd), said, args.join(" "));
    }
  });
});

const SEMGREP = "packages/testkit/test/contract/ci-semgrep.test.mjs";
const COMPAT = "packages/testkit/test/contract/api-compat.test.mjs";

test("without Docker a change to the rules or the API document owes the file that was left out", () => {
  for (const [label, changed, docker, owed] of [
    ["Docker runs them", [".semgrep/a.yml"], true, []],
    ["an unrelated change", ["apps/api/src/a.ts"], false, []],
    ["a rule", [".semgrep/a.yml"], false, [SEMGREP]],
    ["the rules' test", [SEMGREP], false, [SEMGREP]],
    ["the API document", ["apps/api/openapi/v1.json"], false, [COMPAT]],
    ["the script that compares API documents", ["scripts/api-compat.mjs"], false, [COMPAT]],
    ["the comparison's test", [COMPAT], false, [COMPAT]],
    ["the check command, which pins the rules' image", ["scripts/verify.mjs"], false, [SEMGREP]],
    ["an unknown base", undefined, false, [SEMGREP, COMPAT]],
  ]) {
    assert.deepEqual(owedReceipts(changed, docker), owed, label);
  }
});

test("an owed file keeps the quick line red until it has a green receipt for the same tree", () => {
  inRepository({}, (cwd) => {
    const steps = [{ name: "alpha", globs: ["a.txt"], command: ok }];
    const check = () => checkedRun({ cwd, steps, owed: [SEMGREP], log: quiet });
    assert.equal(check(), 1);
    assert.equal(lines(cwd).at(-1).ok, false);
    withReceipts({ cwd, kind: "test", files: [SEMGREP], log: quiet }, () => () => true);
    assert.equal(check(), 0);
    assert.deepEqual(lines(cwd).at(-1), { kind: "quick", tree: treeOf(cwd), file: null, ok: true });
  });
});

test("a failed step leaves the quick line red", () => {
  inRepository({}, (cwd) => {
    const steps = [{ name: "alpha", globs: ["a.txt"], command: bad }];
    assert.equal(checkedRun({ cwd, steps, log: quiet }), 1);
    assert.equal(lines(cwd).at(-1).ok, false);
  });
});
