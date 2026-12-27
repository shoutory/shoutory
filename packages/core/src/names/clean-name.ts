const NAME_MAX = 100;
const UNWANTED_IN_NAME = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/** The first `max` code points: `slice` counts UTF-16 units and can leave half of an emoji. */
export const cutByCodePoint = (text: string, max: number): string => [...text].slice(0, max).join("");

/**
 * A name somebody else chose, as it is safe to show a person or hand to a program: control characters and bidi marks
 * go, and it is cut to length.
 */
export const cleanName = (text: string): string =>
  cutByCodePoint(text.replace(UNWANTED_IN_NAME, "").trim(), NAME_MAX);
