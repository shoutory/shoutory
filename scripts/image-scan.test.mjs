import { strict as assert } from "node:assert";
import { test } from "node:test";
import { judge, scanImage } from "./image-scan.mjs";

const TODAY = "2027-03-10";
const report = (...groups) => ({
  results: [
    {
      packages: [
        {
          package: { name: "libssl3", version: "3.5.0" },
          vulnerabilities: groups.flatMap((group) => group.ids.map((id) => ({ id }))),
          groups,
        },
      ],
    },
  ],
});
const found = (score, id = "DEBIAN-CVE-2027-0001") => ({ ids: [id], aliases: [id], max_severity: score });
const excepted = (until, id = "DEBIAN-CVE-2027-0001") => [{ id, reason: "not reachable", until }];

for (const [why, groups, exceptions, expected] of [
  ["a score under 7.0 passes", [found("6.9")], [], []],
  ["a score of 7.0 fails", [found("7.0")], [], [/libssl3 3\.5\.0: DEBIAN-CVE-2027-0001 scores 7\.0/]],
  ["a finding with no score fails", [found("")], [], [/has no score/]],
  ["an excepted finding passes to the last day", [found("9.8")], excepted(TODAY), []],
  [
    "an exception past its end date fails, and its finding with it",
    [found("9.8")],
    excepted("2027-03-09"),
    [/exception for DEBIAN-CVE-2027-0001 ended 2027-03-09/, /scores 9\.8/],
  ],
  ["an exception past its end date fails with no finding left", [], excepted("2027-01-01"), [/ended/]],
  ["an exception with no end date fails", [], [{ id: "X", reason: "why" }], [/needs an id, a reason/]],
  ["an exception with no reason fails", [], [{ id: "X", until: TODAY }], [/needs an id, a reason/]],
]) {
  test(why, () => {
    const failures = judge(report(...groups), exceptions, TODAY);
    assert.equal(failures.length, expected.length, failures.join("\n"));
    expected.forEach((pattern, at) => {
      assert.match(failures[at], pattern);
    });
  });
}

test("a finding the scanner grouped nowhere fails as one with no score", () => {
  const loose = report();
  loose.results[0].packages[0].vulnerabilities = [{ id: "GHSA-loose" }];
  assert.match(judge(loose, [], TODAY).join(), /GHSA-loose has no score/);
});

const runner = (scan) => (args) => (args[0] === "run" ? scan : { status: 0, stdout: "" });

const marked = (ecosystem, id, score) => {
  const one = report({
    ...found(score, id),
    experimental_analysis: { [id]: { called: true, unimportant: true } },
  });
  one.results[0].packages[0].package.ecosystem = ecosystem;
  return one;
};

for (const [why, scanned, expected] of [
  [
    "a finding Debian marks unimportant is skipped, scored",
    marked("Debian:13", "DEBIAN-CVE-2027-0001", "9.8"),
    0,
  ],
  [
    "a finding Debian marks unimportant is skipped, unscored",
    marked("Debian:13", "DEBIAN-CVE-2027-0001", ""),
    0,
  ],
  ["the same finding without the mark fails", report(found("")), 1],
  ["a mark on another system's advisory is not taken", marked("Ubuntu:24.04", "UBUNTU-CVE-2027-0001", ""), 1],
  ["a mark on an advisory that is not Debian's is not taken", marked("Debian:13", "GHSA-marked", ""), 1],
]) {
  test(why, () => {
    assert.equal(judge(scanned, [], TODAY).length, expected);
  });
}

test("what was skipped is counted and named", () => {
  const said = [];
  const scanned = marked("Debian:13", "DEBIAN-CVE-2027-0001", "");
  const run = runner({ status: 0, stdout: JSON.stringify(scanned) });
  scanImage("app:test", { run, today: TODAY, exceptions: [], say: (line) => said.push(line) });
  assert.deepEqual(said, ["image-scan: skipped 1 that Debian marks unimportant: DEBIAN-CVE-2027-0001"]);
});

// The packages of one source carry the same advisory, one entry each.
const twice = (scanned) => {
  const [first] = scanned.results[0].packages;
  scanned.results[0].packages.push({ ...first, package: { ...first.package, name: "libssl-bin" } });
  return scanned;
};

test("a finding several packages carry is printed once, with each of them", () => {
  assert.deepEqual(judge(twice(report(found("8.1"))), [], TODAY), [
    "libssl3 3.5.0, libssl-bin 3.5.0: DEBIAN-CVE-2027-0001 scores 8.1",
  ]);
});

const saidBy = (scanned, exceptions) => {
  const said = [];
  const run = runner({ status: 0, stdout: JSON.stringify(scanned) });
  const failures = scanImage("app:test", { run, today: TODAY, exceptions, say: (line) => said.push(line) });
  return { failures, said: said.slice(1) };
};

test("a skipped finding several packages carry is counted once", () => {
  const scanned = twice(marked("Debian:13", "DEBIAN-CVE-2027-0001", ""));
  const run = runner({ status: 0, stdout: JSON.stringify(scanned) });
  const said = [];
  scanImage("app:test", { run, today: TODAY, exceptions: [], say: (line) => said.push(line) });
  assert.deepEqual(said, ["image-scan: skipped 1 that Debian marks unimportant: DEBIAN-CVE-2027-0001"]);
});

test("an exception whose finding is gone is named as no longer needed, and nothing fails", () => {
  assert.deepEqual(saidBy(report(), excepted(TODAY)), {
    failures: [],
    said: ["image-scan: the exception for DEBIAN-CVE-2027-0001 is no longer needed"],
  });
});

test("an exception that still holds a finding is not named", () => {
  assert.deepEqual(saidBy(report(found("9.8")), excepted(TODAY)), { failures: [], said: [] });
});

for (const [why, scan] of [
  ["the scanner ends with an error", { status: 127, stdout: "", stderr: "no such image" }],
  ["the scanner read no package", { status: 128, stdout: '{"results":[]}' }],
  ["the answer is not JSON", { status: 0, stdout: "scanning" }],
  ["the answer holds no results", { status: 0, stdout: "{}" }],
]) {
  test(`an image is refused when ${why}`, () => {
    assert.throws(
      () => scanImage("app:test", { run: runner(scan), today: TODAY, exceptions: [] }),
      /cannot be read/,
    );
  });
}

test("the image is saved as an archive and handed to the pinned scanner", () => {
  const asked = [];
  const run = (args) => {
    asked.push(args);
    return { status: args[0] === "run" ? 1 : 0, stdout: JSON.stringify(report(found("8.1"))) };
  };
  const failures = scanImage("app:test", { run, today: TODAY, exceptions: [] });
  assert.equal(failures.length, 1);
  assert.deepEqual([asked[0].slice(0, 3), asked[0].at(-1)], [["image", "save", "-o"], "app:test"]);
  assert.match(asked[1].join(" "), /osv-scanner:v[\d.]+@sha256:\S+ scan image --archive --format json/);
});
