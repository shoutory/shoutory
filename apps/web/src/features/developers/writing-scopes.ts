// The scopes that let an app or a key put a post out. Deleting is not among them: nothing is published by it.
export const WRITING_SCOPES: ReadonlySet<string> = new Set([
  "drafts:create",
  "posts:create",
  "posts:schedule",
]);
