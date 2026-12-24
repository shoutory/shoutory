import { mergeUtm, type UtmValues, unmergeUtm } from "../links/links.js";

export interface TextDefaults {
  readonly signature?: string | null | undefined;
  readonly utm?: UtmValues | null | undefined;
}

// A signature stands in its own paragraph under the text.
const BREAK = "\n\n";

/**
 * What a channel sends: the shared text, its signature under it, and its UTM parameters on every link of both. An empty
 * text stays empty, so a signature alone never passes for a post.
 */
export function applyDefaults(text: string, { signature, utm }: TextDefaults): string {
  if (text === "") return "";
  const signed = signature ? `${text}${BREAK}${signature}` : text;
  return utm ? mergeUtm(signed, utm) : signed;
}

/** The shared text under the layer, or null when applying the defaults to it would not give `sent` again. */
export function removeDefaults(sent: string, defaults: TextDefaults): string | null {
  const { signature, utm } = defaults;
  const plain = utm ? unmergeUtm(sent, utm) : sent;
  const tail = signature ? `${BREAK}${utm ? unmergeUtm(signature, utm) : signature}` : "";
  const shared = plain.endsWith(tail) ? plain.slice(0, plain.length - tail.length) : plain;
  return applyDefaults(shared, defaults) === sent ? shared : null;
}
