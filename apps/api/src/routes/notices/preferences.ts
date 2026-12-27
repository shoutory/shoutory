import { z } from "zod";
import { callDefinerRows } from "../../errors/definer-refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { PREFERENCE_GROUPS, TARGET_KIND_NAMES, TARGET_KINDS } from "../../notify/targets/kinds.js";

// A member's own preferences: the matrix of event groups by channel with its defaults, and the schedule of their digest.
// Every member may read and write their own, so a write asks for no permission; the definers find the caller's member
// row and refuse anyone who is not an active member of the workspace.
const BASE = "/api/v1/workspaces/{workspace_id}/notification-preferences";
const params = z.strictObject({ workspace_id: z.uuid().transform((id) => id.toLowerCase()) });
const switchBody = z.strictObject({
  event_group: z.enum(PREFERENCE_GROUPS),
  channel: z.enum(["in_app", "email", "digest"]),
  enabled: z.boolean(),
});
const scheduleBody = z.strictObject({
  frequency: z.enum(["daily", "weekly"]),
  local_time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  zone: z.string().min(1).max(64).nullable(),
});

interface Schedule {
  frequency: string | null;
  local_time: string | null;
  zone: string | null;
}

function registerRead(app: App): void {
  defineRoute(app, {
    method: "get",
    path: BASE,
    policy: "session",
    access: { workspace: "workspace_id" },
    params,
    handler: async ({ tx, scope }) => {
      const groups = await callDefinerRows(
        tx,
        `SELECT event_group, in_app, email, digest, default_in_app, default_email, default_digest
         FROM app.notification_preferences_read($1)`,
        [scope.workspaceId],
      );
      const stored = await tx.query<Schedule>(
        `SELECT digest_frequency AS frequency, to_char(digest_local_time, 'HH24:MI') AS local_time, digest_tz AS zone
         FROM app.notification_preferences WHERE workspace_id = $1 AND event_type = 'digest_schedule'`,
        [scope.workspaceId],
      );
      const workspace = await tx.query<{ zone: string }>(
        "SELECT default_tz AS zone FROM app.workspaces WHERE id = $1",
        [scope.workspaceId],
      );
      const last = await callDefinerRows(tx, "SELECT * FROM app.digest_state($1)", [scope.workspaceId]);
      const digest = stored.rows[0] ?? { frequency: null, local_time: null, zone: null };
      return {
        groups,
        target_kinds: TARGET_KINDS.map((kind) => ({ kind, name: TARGET_KIND_NAMES[kind] })),
        digest: {
          ...digest,
          workspace_zone: workspace.rows[0]?.zone ?? "UTC",
          last_state: last[0]?.state ?? null,
        },
      };
    },
  });
}

function registerSwitch(app: App): void {
  defineRoute(app, {
    method: "put",
    path: BASE,
    policy: "session",
    access: "user",
    params,
    body: switchBody,
    handler: async ({ inUserTx, params: ids, body }) => {
      await inUserTx((tx) =>
        tx.query("SELECT app.notification_preference_set($1, $2, $3, $4)", [
          ids.workspace_id,
          body.event_group,
          body.channel,
          body.enabled,
        ]),
      );
      return { enabled: body.enabled };
    },
  });
}

function registerSchedule(app: App): void {
  defineRoute(app, {
    method: "put",
    path: `${BASE}/digest-schedule`,
    policy: "session",
    access: "user",
    params,
    body: scheduleBody,
    handler: async ({ inUserTx, params: ids, body }) => {
      await inUserTx((tx) =>
        tx.query("SELECT app.notification_digest_schedule_set($1, $2, $3::time, $4)", [
          ids.workspace_id,
          body.frequency,
          body.local_time,
          body.zone,
        ]),
      );
      return { frequency: body.frequency, local_time: body.local_time, zone: body.zone };
    },
  });
}

export function registerNotificationPreferences(app: App): void {
  registerRead(app);
  registerSwitch(app);
  registerSchedule(app);
}
