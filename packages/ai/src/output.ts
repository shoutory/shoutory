import { bannedWordsIn } from "@shoutory/core/ai/banned-words";
import { type CountingRule, countText } from "@shoutory/core/counting";
import { newLinksOf } from "./links.js";

// An answer is plain text and is shown as text. What is taken out of it is what hides, reorders or loads.

export interface CleanedOutput {
  readonly text: string;
  /** Links that the person's own text does not hold: to be shown before they reach a post. */
  readonly newLinks: readonly string[];
  /** The words to avoid that the text holds. The text is never changed or held back for them. */
  readonly bannedWords: readonly string[];
  /** Only the workspace's own word list is checked, here: no provider is asked about the content. */
  readonly moderation: "local";
}

// Controls but tab and line breaks, lone surrogates, bidi embeddings, overrides and isolates, the zero-width
// characters no script needs, blank fillers and other format characters that show nothing.
const HIDDEN =
  /(?![\t\n\r])[\p{Cc}\p{Cs}]|\u034f|[\u00ad\u115f\u1160\u180e\u200b\u202a-\u202e\u2060-\u206f\u3164\ufeff\uffa0\ufff0-\ufffb\u{1d173}-\u{1d17a}\u{e0080}-\u{e00ff}\u{e01f0}-\u{e0fff}]/gu;
// A variation selector stays only singly after what it can change the look of; any other one can carry hidden bytes.
const STRAY_SELECTOR =
  /(?<![\p{Extended_Pictographic}\p{Script=Han}\d#*])[\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/gu;
// The flags of England, Scotland and Wales are spelt in tag characters; every other tag character goes.
const TAGS =
  /(\u{1f3f4}\u{e0067}\u{e0062}(?:\u{e0065}\u{e006e}\u{e0067}|\u{e0073}\u{e0063}\u{e0074}|\u{e0077}\u{e006c}\u{e0073})\u{e007f})|[\u{e0000}-\u{e007f}]/gu;
// A joiner stays between letters or after a mark, where a script shapes by it, and between the parts of an emoji.
const STRAY_JOINER =
  /(?<![\p{L}\p{M}\p{Extended_Pictographic}\p{Emoji_Modifier}])[\u200c\u200d]|(?<!\p{M})[\u200c\u200d](?![\p{L}\p{M}\p{Extended_Pictographic}])/gu;
// `data:` with a media type or a comma form; the word in prose has a space after it. The bound keeps the look short.
const DATA_ADDRESS = /data:(?=(?:[\w.+:-]{0,127}\/|[;,]))[^\s)\]>"']*/gi;
// A markdown image becomes a link: nothing is fetched until a person asks. The look back starts a run only once.
const IMAGE_MARK = /(?<!!)!+\[/g;

const onePass = (text: string): string =>
  text
    .replace(HIDDEN, "")
    .replace(TAGS, "$1")
    .replace(STRAY_SELECTOR, "")
    .replace(STRAY_JOINER, "")
    .replace(DATA_ADDRESS, "")
    .replace(IMAGE_MARK, "[");

/** The answer as it may be shown, cleaned until nothing changes, with the links the person did not write. */
export function cleanOutput(
  answer: string,
  personText: string,
  avoided: readonly string[] = [],
): CleanedOutput {
  let text = answer;
  for (let before = ""; before !== text; ) {
    before = text;
    text = onePass(text);
  }
  return {
    text,
    newLinks: newLinksOf(text, personText),
    bannedWords: bannedWordsIn(text, avoided),
    moderation: "local",
  };
}

export interface OutputTarget {
  readonly counting: CountingRule;
  readonly maxLength: number;
}

export type OutputState = "complete" | "cut" | "too_long";

/** Only a whole answer within every target's limit is complete; a cut one is said to be cut. */
export function outputState(
  text: string,
  finishReason: string,
  targets: readonly OutputTarget[],
): OutputState {
  if (finishReason !== "stop") return "cut";
  // Many channels count the same way, and the text is read once for each way.
  const counts = new Map<string, number>();
  const over = targets.some(({ counting, maxLength }) => {
    const key = JSON.stringify(counting);
    const count = counts.get(key) ?? countText(counting, text);
    counts.set(key, count);
    return count > maxLength;
  });
  return over ? "too_long" : "complete";
}
