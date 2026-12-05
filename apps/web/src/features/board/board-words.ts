import { useLingui } from "@lingui/react/macro";
import type { BoardColumn } from "@shoutory/core/board";

/** The name of each column, in the words the posts list uses for the same states. */
export function useColumnNames(): Record<BoardColumn, string> {
  const { t } = useLingui();
  return {
    draft: t({ id: "posts.headline.draft", message: "Draft" }),
    in_review: t({ id: "posts.headline.in_review", message: "In review" }),
    changes_requested: t({ id: "posts.headline.changes_requested", message: "Changes requested" }),
    approved: t({ id: "posts.headline.approved", message: "Approved" }),
    scheduled: t({ id: "posts.headline.scheduled", message: "Scheduled" }),
    published: t({ id: "posts.headline.published", message: "Published" }),
    needs_attention: t({ id: "posts.filter.attention", message: "Needs attention" }),
  };
}

/** The word of a post's own status, for the columns that hold more than one. */
export function useStatusWord(): (status: string) => string | undefined {
  const { t } = useLingui();
  const words: Record<string, string> = {
    publishing: t({ id: "posts.headline.publishing", message: "Publishing" }),
    partially_published: t({ id: "posts.headline.partly", message: "Partly published" }),
    needs_attention: t({ id: "posts.filter.attention", message: "Needs attention" }),
    failed: t({ id: "posts.headline.failed", message: "Failed" }),
    missed: t({ id: "posts.headline.missed", message: "Missed" }),
  };
  return (status) => words[status];
}
