import { shareCalendar, shareCalendarItem } from "@shoutory/core/portal/share-view";
import type { AppPool } from "@shoutory/db/pool";
import { z } from "zod";
import { callDefinerRows } from "../../errors/definer-refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { requirePortal, withPortal } from "../../portal/session.js";

// What a client sees through a share link. Every route answers only to a live session of its own kind, and reads
// only through the share definers, which return the allow-listed columns.
const MAX_RANGE_MS = 62 * 86_400_000;
const instant = z.iso.datetime({ offset: true }).transform((text) => new Date(text));
const calendarQuery = z
  .strictObject({ from: instant, to: instant })
  .refine((query) => query.to > query.from && query.to.getTime() - query.from.getTime() <= MAX_RANGE_MS, {
    message: "the range is from before to, and at most 62 days",
  });

function registerCalendar(app: App, pool: AppPool): void {
  defineRoute(app, {
    method: "get",
    path: "/api/share/calendar",
    policy: "portal",
    access: "none",
    query: calendarQuery,
    handler: async ({ portal, query }) => {
      const session = await requirePortal(portal, "calendar");
      const rows = await withPortal(pool, session, (tx) =>
        callDefinerRows<Record<string, unknown>>(tx, "SELECT * FROM app.share_calendar_range($1, $2, $3)", [
          session.workspaceId,
          query.from,
          query.to,
        ]),
      );
      return shareCalendar.parse({
        items: rows.map(({ truncated: _cut, ...item }) => shareCalendarItem.parse(item)),
        truncated: rows[0]?.truncated === true,
        window: { from: query.from.toISOString(), to: query.to.toISOString() },
      });
    },
  });
}

export function registerShareView(app: App, pool: AppPool): void {
  registerCalendar(app, pool);
}
