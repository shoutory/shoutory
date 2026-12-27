import { z } from "zod";
import type { keyedPost } from "../../http/client";
import type { CalendarItem } from "./calendar-data";

const movedSchema = z.object({
  post_id: z.string(),
  variant_id: z.string(),
  outcome: z.string().default("scheduled"),
});

/** The refusal a move gets until the person confirms that the post will wait for approval. */
export const ASKS_FIRST = "approval_reset_needs_confirm";

/**
 * The one call that moves a target to a new wall time in a zone, shared by the quick view, move mode and a drop on the
 * grid. The time the person saw goes with it, so a target moved meanwhile is refused instead of overwritten.
 */
export function rescheduleCall(
  post: ReturnType<typeof keyedPost>,
  workspace: string,
  item: CalendarItem,
  when: { local: string; zone: string; fold?: string; confirmedReset?: boolean },
) {
  return post(movedSchema, `/api/v1/workspaces/${workspace}/posts/${item.post_id}/reschedule`, {
    variant_id: item.variant_id,
    local_due: when.local,
    due_tz: when.zone,
    expected_due_at: item.due_at,
    ...(when.fold === undefined || when.fold === "" ? {} : { fold: when.fold }),
    ...(when.confirmedReset === true ? { confirm_approval_reset: true } : {}),
  });
}
