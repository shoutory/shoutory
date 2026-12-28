// The command line keeps its own words: it takes nothing from the server's packages.
export const REJECT_WORDS: Readonly<Record<string, string>> = {
  type_mismatch: "the file is not what its name says",
  unsupported_type: "this file type is not supported",
  pixel_limit: "the picture has too many pixels",
  too_long: "the video is too long",
  corrupt: "the file is damaged",
  timeout: "processing took too long",
  processing_failed: "the file could not be processed",
  too_large: "the file is too big",
  too_many: "too many files",
  infected: "the file failed the virus check",
};

export const HOLD_WORDS: Readonly<Record<string, string>> = {
  held_restore: "held after a restore",
  held_client: "a client put it on hold",
  held_media: "a file is not ready or was not accepted",
  held_queue_paused: "its queue is paused",
  over_budget: "over the agent's daily limit",
};

/** The words for a reason; one a newer server may name is printed as it came. */
export const wordsOf = (words: Readonly<Record<string, string>>, reason: string): string =>
  words[reason] ?? reason;
