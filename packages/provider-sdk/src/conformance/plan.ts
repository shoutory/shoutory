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
