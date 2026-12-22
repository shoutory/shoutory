// What a server sent must not move the cursor, rewrite a line, break it or reorder it on a terminal.
const UNPRINTABLE = /[\p{Cc}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu;

/** One line of text, safe for a terminal. */
export function printable(text: string): string {
  return text.replace(/[\t\n\r]+/g, " ").replace(UNPRINTABLE, "");
}

const escaped = (character: string): string => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`;

const RAW_IN_JSON = /[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g;

/** One JSON document; JSON itself leaves some terminal controls as they are, so they are escaped too. */
export function jsonText(value: unknown): string {
  return JSON.stringify(value ?? null).replace(RAW_IN_JSON, escaped);
}
