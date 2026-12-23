import { MAX_TEXT } from "./result.js";

// A write whose work is done, and a read that can be cut, answer less rather than too_large. `smaller` takes away
// part of the answer and says so in it, or answers nothing when it has no more to give.
export function fitted<T extends object>(answer: T, smaller: (answer: T) => T | undefined): T {
  let now = answer;
  while (JSON.stringify(now).length > MAX_TEXT) {
    const next = smaller(now);
    if (next === undefined) break;
    now = next;
  }
  return now;
}

/** A page too long for one answer is read again with fewer rows, so that its cursor still leads to the rest. */
export async function fittedPage<T>(limit: number, read: (limit: number) => Promise<T>): Promise<T> {
  let size = limit;
  let answer = await read(size);
  while (size > 1 && JSON.stringify(answer).length > MAX_TEXT) {
    size = Math.max(1, Math.floor(size * 0.8));
    answer = await read(size);
  }
  return answer;
}

/** Four fifths of a text, never ending in half a character. */
export const shorter = (text: string): string =>
  text.slice(0, Math.floor(text.length * 0.8)).replace(/[\uD800-\uDBFF]$/, "");

export const fewer = <T>(rows: readonly T[]): T[] => rows.slice(0, Math.floor(rows.length * 0.8));
