const NAME_MAX = 100;
const UNWANTED_IN_NAME = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/**
 * A name somebody else chose, as it is safe to show a person or hand to a program: control characters and bidi marks
 * go, and it is cut to length.
 */
export const cleanName = (text: string): string =>
  Array.from(text.replace(UNWANTED_IN_NAME, "").trim()).slice(0, NAME_MAX).join("");
