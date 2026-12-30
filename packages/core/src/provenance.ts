// Whether AI wrote a channel's version of a post wholly or in part. This is the only place that makes a level.

export const AI_LEVELS = ["some", "full"] as const;
export type AiLevel = (typeof AI_LEVELS)[number];

export interface Provenance {
  level: AiLevel;
  generation_ids: string[];
}

export interface ProvenanceFacts {
  /** The kept answers the variant names. */
  readonly ids: readonly string[];
  /** Every text of the variant is one of those answers word for word. */
  readonly everyPart: boolean;
  /** The texts are exactly those of the version the draft comes from, whose mark is `source`. */
  readonly unchanged: boolean;
  readonly source: Provenance | undefined;
}

export function provenanceOf({ ids, everyPart, unchanged, source }: ProvenanceFacts): Provenance | undefined {
  if (ids.length === 0) return undefined;
  // An unchanged text stays wholly AI's after its answers are gone.
  const stillFull =
    unchanged && source?.level === "full" && ids.every((id) => source.generation_ids.includes(id));
  return { level: everyPart || stillFull ? "full" : "some", generation_ids: [...ids] };
}
