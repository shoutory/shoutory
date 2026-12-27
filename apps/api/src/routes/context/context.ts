import { TEXTS as ARABIC } from "@shoutory/core/reasons/ar";
import { TEXTS as ENGLISH } from "@shoutory/core/reasons/en";
import { z } from "zod";
import type { HealthProvider } from "../../channels/health.js";
import { type ContextPart, readWorkspaceContext } from "../../context/workspace-context.js";
import { callDefiner } from "../../errors/definer-refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { expectedNumber } from "../../posts/preconditions.js";

// What a person reads on the workspace home and what the team writes for every connected agent. Reading the notes and
// the attention list needs posts.view; writing the notes needs settings.manage, and the definer checks it again.
const NOTES_CHARS = 2000;
const workspaceParams = z.strictObject({ workspace_id: z.uuid().transform((id) => id.toLowerCase()) });
const NOTES = "/api/v1/workspaces/{workspace_id}/notes";
const ATTENTION = "/api/v1/workspaces/{workspace_id}/attention";
const VIEW = { workspace: "workspace_id", permission: "posts.view" } as const;
const MANAGE = { workspace: "workspace_id", permission: "settings.manage" } as const;
// Channel items name channels, so only a caller who may view channels gets them.
const ATTENTION_ONLY: ReadonlySet<ContextPart> = new Set(["attention"]);
const WITH_CHANNELS: ReadonlySet<ContextPart> = new Set(["channels", "attention"]);

// The limit counts code points, as a person counts what they typed, so an emoji or an Arabic letter is one.
const notesInput = z.strictObject({
  text: z
    .string()
    .refine((text) => Array.from(text).length <= NOTES_CHARS, "at most 2,000 characters")
    .refine((text) => !text.includes("\u0000"), "no NUL character"),
});

interface Notes {
  text: string;
  version: number;
}
const READ = "SELECT body AS text, version FROM app.workspace_notes WHERE workspace_id = $1";

export interface ContextRouteOptions {
  readonly auth: { readonly ipHmac: (address: string) => Buffer };
  readonly now?: () => number;
}

export function registerWorkspaceContext(
  app: App,
  providers: Readonly<Record<string, Pick<HealthProvider, "manifest">>>,
  options: ContextRouteOptions,
): void {
  registerNotes(app, options);
  registerAttention(app, providers, options);
}

function registerNotes(app: App, options: ContextRouteOptions): void {
  defineRoute(app, {
    method: "get",
    path: NOTES,
    policy: "session",
    access: VIEW,
    params: workspaceParams,
    handler: async ({ tx, scope }): Promise<Notes> => {
      const found = await tx.query<Notes>(READ, [scope.workspaceId]);
      return found.rows[0] ?? { text: "", version: 1 };
    },
  });
  defineRoute(app, {
    method: "put",
    path: NOTES,
    policy: "session",
    access: MANAGE,
    params: workspaceParams,
    body: notesInput,
    handler: async ({ c, tx, scope, body, clientAddress }): Promise<Notes> => {
      const expected = expectedNumber(c);
      const saved = await callDefiner<{ body: string; version: number }>(
        tx,
        "SELECT * FROM app.workspace_notes_save($1, $2, $3)",
        [scope.workspaceId, body.text, expected],
      );
      await tx.query("SELECT app.audit_insert($1, 'workspace', $2, $3, $4, '{}'::jsonb)", [
        "workspace.notes_saved",
        scope.workspaceId,
        c.get("requestId"),
        options.auth.ipHmac(clientAddress),
      ]);
      return { text: saved.body, version: saved.version };
    },
  });
}

function registerAttention(
  app: App,
  providers: Readonly<Record<string, Pick<HealthProvider, "manifest">>>,
  options: ContextRouteOptions,
): void {
  defineRoute(app, {
    method: "get",
    path: ATTENTION,
    policy: "session",
    access: VIEW,
    params: workspaceParams,
    handler: async ({ tx, scope }) => {
      const now = new Date(options.now?.() ?? Date.now());
      const parts = scope.permissions.has("channels.view") ? WITH_CHANNELS : ATTENTION_ONLY;
      const read = await readWorkspaceContext(tx, scope, now, parts, providers);
      return {
        items: (read.attention ?? []).map((item) => ({
          event: item.event,
          reason: item.reason,
          message: { en: ENGLISH[item.reason].message, ar: ARABIC[item.reason].message },
          next_step: { en: ENGLISH[item.reason].next_step, ar: ARABIC[item.reason].next_step },
          fix: item.fix,
          subject: item.subject,
          at: item.at,
          zone: item.zone,
        })),
      };
    },
  });
}
