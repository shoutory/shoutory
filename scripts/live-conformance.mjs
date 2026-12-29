// Build first (`pnpm build`), then run from the repository root. `docs/providers/live-conformance.md` lists the arguments.
//
//   node scripts/live-conformance.mjs <provider> --mode simulator --out <recording file>
//   node scripts/live-conformance.mjs <provider> --mode live --credentials <file> --state <file> --phase 1 --written-yes <text>
//   node scripts/live-conformance.mjs <provider> --mode live --credentials <file> --state <file> --phase 2 --written-yes <text> --out <recording file>
//   node scripts/live-conformance.mjs <provider> --mode live --credentials <file> --state <file> --only <ids> --written-yes <text> --out <recording file>
//
// A live run reads nothing from the environment: every mode, file and yes is an argument.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = new URL("../", import.meta.url);
const rootPath = fileURLToPath(root);
const load = (path) => import(new URL(path, root).href);
const { chooseSteps, planRun } = await load("packages/provider-sdk/dist/conformance/plan.js");
const { fetchFor, runScenarios, simulatorExchanges, stepsOf, verifyBeforeWrite } = await load(
  "packages/provider-sdk/dist/conformance/run.js",
);
const { createPlaceholderMap } = await load(
  "packages/provider-sdk/dist/conformance/recorded/placeholders.js",
);
const { recordingText } = await load("packages/provider-sdk/dist/conformance/recorded/record.js");
const { isSavedRun } = await load("packages/provider-sdk/dist/conformance/recorded/loader.js");
const { createOperatorPolicy } = await load("packages/provider-sdk/dist/egress/policy.js");
const { builtInManifests } = await load("packages/provider-registry/dist/index.js");

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    mode: { type: "string" },
    credentials: { type: "string" },
    state: { type: "string" },
    phase: { type: "string" },
    only: { type: "string" },
    out: { type: "string" },
    visibility: { type: "string" },
    "written-yes": { type: "string" },
    "public-yes": { type: "string" },
  },
});

const fail = (message) => {
  console.error(message);
  process.exit(1);
};

const providerId = positionals[0];
if (!builtInManifests.some((manifest) => manifest.id === providerId)) fail(`unknown provider: ${providerId}`);
if (values.mode !== "live" && values.mode !== "simulator") fail("--mode must be live or simulator");
if (values.visibility !== undefined && values.visibility !== "private" && values.visibility !== "public")
  fail("--visibility must be private or public");

// A credential file and a state file hold secrets and ids: neither may sit inside the repository.
function outside(path, name) {
  if (path === undefined) fail(`${name} is required`);
  const absolute = resolve(path);
  const inside = relative(rootPath, absolute);
  if (!inside.startsWith("..") && !isAbsolute(inside)) fail(`${name} must be outside the repository`);
  return absolute;
}

const providerModule = await load(`packages/providers/${providerId}/dist/conformance.js`);
const conformance = providerModule[`${providerId}Conformance`];
const orFail = (make) => {
  try {
    return make();
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
};
const plan = orFail(() =>
  planRun({
    facts: conformance.facts,
    mode: values.mode,
    writtenYes: values["written-yes"],
    publicYes: values["public-yes"],
    visibility: values.visibility,
  }),
);
// Tried rather than asked: the folder's mode says nothing reliable on every system.
function takesWrite(path) {
  const there = existsSync(path);
  try {
    closeSync(openSync(path, there ? "r+" : "wx", 0o600));
    if (!there) unlinkSync(path);
    return true;
  } catch (error) {
    if (typeof error.code === "string") return false;
    throw error;
  }
}

// Compared without case, so a second spelling of one file is refused on a system that takes it for the same.
const sameFile = (one, other) =>
  other !== undefined && resolve(one).toLowerCase() === resolve(other).toLowerCase();

const { only, phase } = orFail(() =>
  chooseSteps({
    mode: values.mode,
    only: values.only,
    phase: values.phase,
    out: values.out,
    known: stepsOf(conformance).map((step) => step.id),
    stateExists: values.state !== undefined && existsSync(resolve(values.state)),
    stateWritable: values.state === undefined || takesWrite(resolve(values.state)),
    outTaken:
      values.out !== undefined &&
      (existsSync(resolve(values.out)) ||
        sameFile(values.out, values.state) ||
        sameFile(values.out, values.credentials)),
    outWritable: values.out === undefined || takesWrite(resolve(values.out)),
  }),
);

console.log(`provider ${providerId}, ${values.mode}, ${plan.visibility}`);
console.log(`steps: ${(only ?? plan.steps.map((step) => step.action)).join(", ")}`);
for (const line of plan.verifies) console.log(`verifies: ${line}`);
for (const line of plan.takesAsGiven) console.log(`takes as given: ${line}`);

function writeRecording(origin, exchanges, map) {
  if (values.out === undefined) fail("--out is required to write a recording");
  const text = recordingText(origin, exchanges, map, only);
  mkdirSync(dirname(resolve(values.out)), { recursive: true });
  writeFileSync(resolve(values.out), `${text}\n`);
  console.log(`wrote ${values.out}`);
}

if (values.mode === "simulator") {
  const { onto } = await load("packages/testkit/dist/simulator/rewrite.js");
  writeRecording("simulator", await simulatorExchanges(conformance, onto, only), createPlaceholderMap());
  process.exit(0);
}

const credentialsPath = outside(values.credentials, "--credentials");
const statePath = outside(values.state, "--state");
// A parser's own message quotes the text it could not read, which here holds secrets and ids.
function readJson(path, option) {
  const text = readFileSync(path, "utf8");
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return fail(`the ${option} file is not valid JSON`);
    throw error;
  }
}

const credentials = readJson(credentialsPath, "--credentials");
// A header takes no line break, and the error that says so quotes the whole value.
const CONTROL = /[\p{Cc}\u2028\u2029]/u;
if (Object.values(credentials).some((value) => typeof value === "string" && CONTROL.test(value)))
  fail("the --credentials file holds a value with a control character");
const map = createPlaceholderMap();
for (const value of Object.values(credentials)) if (typeof value === "string") map.add(value);

const { account, badAccount } = conformance.liveAccounts(credentials);
const policy = {
  request: conformance.egress(credentials),
  operator: createOperatorPolicy({ allowCidrs: [] }),
};
const clock = { now: () => new Date(), elapse: () => undefined };
const terminal = createInterface({ input: process.stdin, output: process.stdout });
let saved = { ids: [], exchanges: [] };
if (phase === 2) saved = readJson(statePath, "--state");
if (!isSavedRun(saved)) fail("the --state file does not hold the state of a run");
const state = new Map(saved.ids);
let exchanges = saved.exchanges;
// The state file holds raw ids and answers and is as sensitive as the credential file; it stays outside the repository.
// It is written after every scenario, so a stop of any kind leaves the ids of the posts made so far.
const save = () => writeFileSync(statePath, JSON.stringify({ ids: [...state], exchanges }), { mode: 0o600 });
// The ids and the reason are printed first, so a save that fails takes neither with it.
const stopWith = (message) => {
  if (state.size > 0)
    console.error(`posts that may still exist, delete them by hand: ${[...state.values()].join(", ")}`);
  console.error(message);
  save();
  process.exit(1);
};
const confirmSeen = async (what) => {
  const answer = await terminal.question(`Look at ${what} on the account. Type "seen" to go on: `);
  if (answer.trim() !== "seen") stopWith("stopped: the post was not confirmed as seen");
};
const options = {
  conformance,
  fetch: fetchFor({ kind: "live", policy }),
  clock,
  account,
  badAccount,
  visibility: plan.visibility,
  state,
  confirmSeen,
  notify: (line) => console.log(line),
};
const stop = phase === 2 ? undefined : await verifyBeforeWrite(options);
if (stop) fail(`stopped before any write: ${stop}`);
try {
  await runScenarios({
    ...options,
    phase: phase ?? 1,
    ...(only === undefined ? {} : { only }),
    afterScenario: (made) => {
      exchanges = [...saved.exchanges, ...made];
      save();
    },
  });
} catch (error) {
  terminal.close();
  stopWith(error instanceof Error ? error.message : String(error));
}
terminal.close();
if (only !== undefined && state.size > 0)
  console.log(`delete by hand any of these posts still there: ${[...state.values()].join(", ")}`);
if (phase !== 1) writeRecording("live", exchanges, map);
