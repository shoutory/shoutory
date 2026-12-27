import { z } from "zod";
import { type App, defineRoute } from "../../http/define-route.js";
import { asAdmin } from "./admin.js";

const count = z.number().int().nonnegative();
const outcomes = z.object({
  published: count,
  partly_published: count,
  failed: count,
  missed: count,
  recorded: count,
  success_rate: z.number().min(0).max(1).nullable(),
});
const sized = z.object({ total: count, new: count.nullable() });

// The answer is this list and no more: a figure the database adds does not leave until it is named here.
const figures = z.object({
  as_of: z.iso.datetime({ offset: true }),
  posts: outcomes,
  has_endings: z.boolean(),
  by_network: z.array(outcomes.extend({ provider_id: z.string() })),
  by_origin: z.array(outcomes.extend({ origin: z.enum(["app", "api", "agents", "imports", "automatic"]) })),
  by_day: z.array(z.object({ day: z.iso.date(), published: count, failed: count })).nullable(),
  organizations: z.object({ active: count, idle: count }),
  people: sized,
  workspaces: sized,
  channels: sized,
  channels_to_reconnect: count,
  scheduled: count,
  files: count,
  stored_bytes: count,
  first_post: z.object({ organizations: count, median_seconds: z.number().nullable() }),
});

const DAYS = { "7": 7, "30": 30, all: null } as const;
const windowQuery = z.strictObject({ window: z.enum(["7", "30", "all"]) });

export function registerPlatformNumbers(app: App): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/admin/platform-numbers",
    policy: "session",
    access: "user",
    query: windowQuery,
    handler: ({ query, inUserTx }) =>
      asAdmin(inUserTx, async (tx) => {
        const { rows } = await tx.query<{ figures: unknown }>(
          "SELECT app.platform_figures(now(), $1) AS figures",
          [DAYS[query.window]],
        );
        return figures.parse(rows[0]?.figures);
      }),
  });
}
