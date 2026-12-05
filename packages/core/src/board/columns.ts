// The statuses a post is stored with, and the board column each one is shown in. The API and the screens read both from
// here, so a status added to the list without a column fails a test instead of vanishing from the board.
export const POST_STATUSES = [
  "draft",
  "in_review",
  "changes_requested",
  "approved",
  "scheduled",
  "publishing",
  "published",
  "partially_published",
  "needs_attention",
  "failed",
  "missed",
  "archived",
] as const;
type PostStatus = (typeof POST_STATUSES)[number];

export const BOARD_COLUMNS = [
  "draft",
  "in_review",
  "changes_requested",
  "approved",
  "scheduled",
  "published",
  "needs_attention",
] as const;
export type BoardColumn = (typeof BOARD_COLUMNS)[number];

/** The columns that exist only for an approval policy: they show when the workspace has one or the column has cards. */
export const REVIEW_COLUMNS: readonly BoardColumn[] = ["in_review", "changes_requested", "approved"];

/** The statuses each column holds. An archived post has no column. */
export const COLUMN_STATUSES: Readonly<Record<BoardColumn, readonly PostStatus[]>> = {
  draft: ["draft"],
  in_review: ["in_review"],
  changes_requested: ["changes_requested"],
  approved: ["approved"],
  scheduled: ["scheduled", "publishing"],
  published: ["published"],
  needs_attention: ["partially_published", "needs_attention", "failed", "missed"],
};
