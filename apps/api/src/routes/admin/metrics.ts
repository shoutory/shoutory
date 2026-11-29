import { type App, defineRoute } from "../define-route.js";
import { asAdmin } from "./admin.js";

// Counts over every organization and no id: the median is null, never zero, while no organization has a first post.
export function registerMetrics(app: App): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/admin/metrics",
    policy: "session",
    access: "user",
    handler: ({ inUserTx }) =>
      asAdmin(inUserTx, async (tx) => {
        const { rows } = await tx.query<{
          organizations: string;
          with_first_post: string;
          median_seconds: number | null;
        }>("SELECT organizations, with_first_post, median_seconds FROM app.activation_metrics()");
        const row = rows[0];
        return {
          organizations: Number(row?.organizations ?? 0),
          organizations_with_first_post: Number(row?.with_first_post ?? 0),
          median_seconds_to_first_post: row?.median_seconds ?? null,
        };
      }),
  });
}
