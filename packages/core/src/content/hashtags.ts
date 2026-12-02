import { z } from "zod";

// A hashtag is letters, marks, digits and `_` of any script. A group stores its tags without the leading `#`.
const TAG = /^[\p{L}\p{M}\p{N}_]{1,100}$/u;

export const GROUP_LIMITS = { tags: 60 } as const;

// A `#` that starts a word: not the end of another word (`a#b`), an entity (`&#39;`) or a second mark.
const HASHTAG = /(?<![\p{L}\p{M}\p{N}_&#])#[\p{L}\p{M}\p{N}_]{1,100}/gu;

/** How many hashtags `text` holds. */
export const hashtagCount = (text: string): number => text.match(HASHTAG)?.length ?? 0;

/** One tag as a person typed it: a leading `#` is dropped and anything outside the tag characters is refused. */
export const hashtagTag = z
  .string()
  .transform((tag) => tag.replace(/^#/u, ""))
  .pipe(z.string().regex(TAG));
