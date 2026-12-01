import type { keyedPost } from "../../http/client";
import { scheduledSchema } from "../composer/publish-calls";
import type { CalendarItem } from "./calendar-data";

/** The schedule call for one target of a post: its new wall time in a zone, and the choice of a repeated hour if asked. */
export function scheduleCall(
  post: ReturnType<typeof keyedPost>,
  workspace: string,
  item: CalendarItem,
  when: { local: string; zone: string; fold?: string },
) {
  return post(scheduledSchema, `/api/v1/workspaces/${workspace}/posts/${item.post_id}/schedule`, {
    local_due: when.local,
    due_tz: when.zone,
    variant_ids: [item.variant_id],
    ...(when.fold === undefined || when.fold === "" ? {} : { fold: when.fold }),
  });
}
