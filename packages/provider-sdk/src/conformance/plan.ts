export interface ProviderFacts {
  readonly id: string;
  /** False for a provider whose first write is public, with no private or unlisted mode. */
  readonly privateMode: boolean;
  /** What the run itself checks before it writes. */
  readonly verifies: readonly string[];
  /** What the run takes from the person's stated arguments and cannot check. */
  readonly takesAsGiven: readonly string[];
}

export interface PlanInput {
  readonly facts: ProviderFacts;
  readonly mode: "live" | "simulator";
  /** The first written yes, typed on the command line; a live run never starts without it. */
  readonly writtenYes?: string | undefined;
  /** The second written yes, for a public write. */
  readonly publicYes?: string | undefined;
  readonly visibility?: "private" | "public";
}

export interface PlanStep {
  readonly action: "write" | "read_back" | "delete" | "delete_again";
  /** A delete runs only after a person has said the post was seen. */
  readonly awaits?: "seen";
}

export interface RunPlan {
  readonly visibility: "private" | "public";
  readonly steps: readonly PlanStep[];
  readonly verifies: readonly string[];
  readonly takesAsGiven: readonly string[];
}

const STEPS: readonly PlanStep[] = [
  { action: "write" },
  { action: "read_back" },
  { action: "delete", awaits: "seen" },
  { action: "delete_again", awaits: "seen" },
];

const given = (value: string | undefined) => value !== undefined && value.trim() !== "";

export interface ChoiceInput {
  readonly mode: "live" | "simulator";
  /** The ids of `--only`, separated by commas. */
  readonly only?: string | undefined;
  readonly phase?: string | undefined;
  readonly out?: string | undefined;
  /** Every id of the provider's scenarios and probes. */
  readonly known: readonly string[];
  readonly stateExists: boolean;
  /** The state file, or its folder when it is not there yet, takes a write. */
  readonly stateWritable: boolean;
  /** The recording file exists, or is the state or the credentials file. */
  readonly outTaken: boolean;
  /** The recording file takes a write where it is named; no folder is made for it. */
  readonly outWritable: boolean;
}

export interface Choice {
  readonly only?: readonly string[];
  readonly phase?: 1 | 2;
}

function namedSteps(only: string, known: readonly string[]): string[] {
  const ids = only
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id !== "");
  if (ids.length === 0) throw new Error("--only needs at least one id");
  const unknown = ids.filter((id) => !known.includes(id));
  if (unknown.length > 0)
    throw new Error(`unknown step: ${unknown.join(", ")}; the steps are ${known.join(", ")}`);
  return ids;
}

// A new run would overwrite the ids an earlier one left in its state file, one that cannot save them would lose them,
// and a run with nowhere to write would lose its recording.
function refuseFiles(input: ChoiceInput): void {
  const { phase, out, stateExists, stateWritable, outTaken, outWritable } = input;
  if (phase !== "2" && stateExists)
    throw new Error("the state file exists: name a new --state file, so no saved id is lost");
  if (!stateWritable)
    throw new Error("the --state file cannot be written: its folder must exist and take a write");
  if (phase === "1") return;
  if (out === undefined) throw new Error("--out is required to write a recording");
  if (outTaken)
    throw new Error(
      "--out must name a new file: not one that exists, the state file or the credentials file",
    );
  if (!outWritable)
    throw new Error("the --out file cannot be written: its folder must exist and take a write");
}

// Pure. A command line that cannot be carried out to its end is refused before the first request.
export function chooseSteps(input: ChoiceInput): Choice {
  const { mode, only, phase, known } = input;
  const ids = only === undefined ? undefined : namedSteps(only, known);
  if (mode === "simulator") return ids === undefined ? {} : { only: ids };
  if (ids !== undefined && phase !== undefined) throw new Error("--only takes no --phase");
  if (ids === undefined && phase !== "1" && phase !== "2") throw new Error("--phase must be 1 or 2");
  refuseFiles(input);
  return ids === undefined ? { phase: phase === "2" ? 2 : 1 } : { only: ids };
}

// Pure: it reads nothing from the network, the environment or a file.
export function planRun(input: PlanInput): RunPlan {
  const visibility = input.visibility ?? "private";
  const { facts } = input;
  if (input.mode === "live") {
    if (!given(input.writtenYes)) throw new Error("a live run needs the first written yes argument");
    const publicWrite = visibility === "public" || !facts.privateMode;
    if (publicWrite && !given(input.publicYes))
      throw new Error(`a public write on ${facts.id} needs the second written yes argument`);
  }
  return {
    visibility: input.mode === "live" && !facts.privateMode ? "public" : visibility,
    steps: STEPS,
    verifies: facts.verifies,
    takesAsGiven: facts.takesAsGiven,
  };
}
