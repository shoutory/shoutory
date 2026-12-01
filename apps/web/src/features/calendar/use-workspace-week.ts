import { useEffect, useState } from "react";
import { z } from "zod";
import { ApiError, request } from "../../http/client";
import type { WorkspaceWeek } from "./week-info";

const weekSchema = z.object({
  week_start: z.number().int().nullable().default(null),
  weekend_days: z.array(z.number().int()).nullable().default(null),
});

/**
 * The week the workspace sets: undefined while it is read, and null when the read fails, so the calendar follows the
 * language, which is a safe week to show. The calendar reads its items after this settles, so no read is made for a week
 * that is then replaced.
 */
export function useWorkspaceWeek(workspace: string): WorkspaceWeek | null | undefined {
  const [week, setWeek] = useState<WorkspaceWeek | null | undefined>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    setWeek(undefined);
    request(weekSchema, `/api/v1/workspaces/${workspace}`, { signal: controller.signal }).then(
      (found) => {
        if (!controller.signal.aborted) setWeek(found);
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        // A refused or failed read leaves the language's week; only a bug is raised.
        if (!(error instanceof ApiError)) throw error;
        setWeek(null);
      },
    );
    return () => controller.abort();
  }, [workspace]);
  return week;
}
