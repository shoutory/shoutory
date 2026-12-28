// Lists what did not end the same in the passes of the weekly repeat run: `node scripts/repeat-diff.mjs <folder>`, the
// folder holding one `repeat-<suite>-<pass>` folder for each pass, with its `report.json` (vitest's or Playwright's
// JSON) and `days.txt` (the UTC date before and after), and `clock.txt` where a pass set its clock. REPEAT_MIDNIGHT=true
// asks for a pass across midnight.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const SUITES = ["integration", "journeys-a", "journeys-b"];
export const PASSES = ["first", "second", "midnight"];

const fromVitest = ({ testResults }) =>
  testResults.flatMap((file) =>
    file.assertionResults.map((one) => [`${file.name} ${one.fullName}`, one.status]),
  );

const fromPlaywright = ({ specs = [], suites = [] }, path = []) => [
  ...specs.flatMap((spec) =>
    spec.tests.map((one) => [[one.projectName, spec.file, ...path, spec.title].join(" "), one.status]),
  ),
  ...suites.flatMap((suite) => fromPlaywright(suite, [...path, suite.title])),
];

function outcomesOf(file) {
  if (!existsSync(file)) return null;
  const report = JSON.parse(readFileSync(file, "utf8"));
  return new Map(report.testResults ? fromVitest(report) : fromPlaywright(report));
}

function unsame(suite, passes) {
  const names = new Set(passes.flatMap(([, outcomes]) => [...outcomes.keys()]));
  return [...names].sort().flatMap((name) => {
    const ended = passes.map(([pass, outcomes]) => [pass, outcomes.get(name) ?? "absent"]);
    if (new Set(ended.map(([, status]) => status)).size === 1) return [];
    return [`${suite}: ${name}: ${ended.map((one) => one.join(" ")).join(", ")}`];
  });
}

function crossed(folder) {
  const file = join(folder, "days.txt");
  if (!existsSync(file)) return false;
  const [began, ended] = readFileSync(file, "utf8").trim().split("\n");
  return Boolean(ended) && began !== ended;
}

export function differences(folder, { midnight }) {
  return SUITES.flatMap((suite) => {
    const own = (pass) => join(folder, `repeat-${suite}-${pass}`);
    const passes = PASSES.map((pass) => [pass, outcomesOf(join(own(pass), "report.json"))]);
    const silent = passes.filter(([, outcomes]) => outcomes === null);
    const read = passes.filter(([, outcomes]) => outcomes !== null);
    return [
      ...silent.map(([pass]) => `${suite}: the ${pass} pass left no report`),
      ...(midnight && !crossed(own("midnight")) ? [`${suite}: the midnight pass crossed no midnight`] : []),
      ...unsame(suite, read),
    ];
  });
}

export const clockNotes = (folder) =>
  SUITES.filter((suite) => existsSync(join(folder, `repeat-${suite}-midnight`, "clock.txt"))).map(
    (suite) => `${suite}: the midnight pass ran with its clock set`,
  );

if (import.meta.main) {
  const folder = process.argv[2];
  if (!folder) throw new Error("usage: repeat-diff.mjs <folder>");
  const found = differences(folder, { midnight: process.env.REPEAT_MIDNIGHT === "true" });
  for (const line of [...clockNotes(folder), ...found]) process.stdout.write(`${line}\n`);
  process.stdout.write(`repeat-diff: ${found.length === 0 ? "the same every time" : found.length}\n`);
  process.exitCode = found.length === 0 ? 0 : 1;
}
