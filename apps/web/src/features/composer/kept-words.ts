const PREFIX = "shoutory.draft.";
// Copies kept before they named their writer: nothing reads them any more.
const UNOWNED = "shoutory.composer.";

/** Where a person's unsaved words are kept on this device; another member of the same browser never reads them. */
export const keptKey = (userId: string, workspace: string, postId: string | undefined): string =>
  `${PREFIX}${userId}.${workspace}.${postId ?? "new"}`;

/** For a sign out: the person's copies go, and the ones that name no writer. */
export function forgetKeptWords(userId: string | undefined): void {
  try {
    const gone = Object.keys(localStorage).filter(
      (key) => key.startsWith(UNOWNED) || (userId !== undefined && key.startsWith(`${PREFIX}${userId}.`)),
    );
    for (const key of gone) localStorage.removeItem(key);
  } catch (error) {
    if (!(error instanceof DOMException)) throw error;
  }
}
