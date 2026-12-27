import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { LEDGER_TRANSITIONS, TERMINAL_STATES } from "./ledger-transitions.js";

const ended = (state: string | undefined) => TERMINAL_STATES.some((terminal) => terminal === state);
const inFlight = (states: readonly string[]) => states.filter((state) => !ended(state)).length;

// One step moves one operation of the target, or starts one when the one-in-flight index would let it in.
function step(states: readonly string[], pick: number): readonly string[] {
  const starts = inFlight(states) === 0 ? LEDGER_TRANSITIONS.filter((move) => move.from === "none") : [];
  const next = [
    ...starts.map((move) => [...states, move.to]),
    ...states.flatMap((state, at) =>
      LEDGER_TRANSITIONS.filter((move) => move.from === state).map((move) => states.with(at, move.to)),
    ),
  ];
  return next[pick % next.length] ?? states;
}

describe("any walk over the seeded moves of one target", () => {
  it("never brings an ended operation back", () => {
    fc.assert(
      fc.property(fc.array(fc.nat(10_000), { minLength: 1, maxLength: 60 }), (picks) => {
        let states: readonly string[] = [];
        for (const pick of picks) {
          const after = step(states, pick);
          expect(states.filter((state, at) => ended(state) && !ended(after[at]))).toEqual([]);
          states = after;
        }
      }),
      { numRuns: 1000, seed: 20_260_101 },
    );
  });
});
