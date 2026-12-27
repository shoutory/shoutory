import { z } from "zod";
import { buildVariantViews, type ChannelFacts, type ViewTarget } from "../approval/view-model.js";
import { token, tokenize } from "./sanitize.js";
import {
  type MarksByProvider,
  shownExtras,
  shownExtrasShape,
  shownFile,
  shownFiles,
} from "./shown-extras.js";

// What a share link shows. Every field is named here, so a column added to a table never reaches a client by
// accident: no id, author, label, setting or hold reason, only the plain facts of a scheduled post.
export const shareCalendarItem = z.strictObject({
  ref: z.int().positive(),
  local_due: z.string(),
  due_tz: z.string().nullable(),
  status: z.enum(["scheduled", "published"]),
  excerpt: z.string().nullable(),
  channel_name: z.string(),
});
export type ShareCalendarItem = z.infer<typeof shareCalendarItem>;

export const shareCalendar = z.strictObject({
  items: z.array(shareCalendarItem),
  truncated: z.boolean(),
  window: z.strictObject({ from: z.string(), to: z.string() }),
});
export type ShareCalendar = z.infer<typeof shareCalendar>;

const previewVariant = z.strictObject({
  ref: z.int().nonnegative(),
  channel_name: z.string(),
  locale: z.string().nullable(),
  post_type: z.string(),
  text: z.array(token),
  parts: z.array(z.strictObject({ kind: z.string(), text: z.array(token) })),
  media: z.array(shownFile),
  ...shownExtrasShape,
  schedule: z.strictObject({ local_due: z.string(), due_tz: z.string(), due_at: z.string() }).nullable(),
  published_at: z.string().nullable(),
});

export const sharePreview = z.strictObject({
  variants: z.array(previewVariant),
  can_comment: z.boolean(),
  expires_at: z.string(),
});
export type SharePreview = z.infer<typeof sharePreview>;

interface PreviewTarget extends Omit<ViewTarget, "variant_id" | "local_due" | "due_tz" | "due_at"> {
  local_due: string | null;
  due_tz: string | null;
  due_at: string | null;
  published_at: string | null;
}

/** The definer's answer for a preview link, before the snapshot is turned into variants. */
export interface SharePreviewRow {
  readonly snapshot: unknown;
  readonly targets: readonly PreviewTarget[];
  readonly channels: Readonly<Record<string, { display_name: string; provider_id: string }>>;
  readonly ready_copies?: readonly string[];
  readonly can_comment: boolean;
  readonly expires_at: string;
}

/** The post as the client sees it: one variant per channel, text as tokens, no id of a channel, variant or author. */
export function sharePreviewAnswer(row: SharePreviewRow, providers: MarksByProvider): SharePreview {
  const views = buildVariantViews(
    row.snapshot,
    row.targets.map((target) => ({
      ...target,
      variant_id: "",
      local_due: target.local_due ?? "",
      due_tz: target.due_tz ?? "",
      due_at: target.due_at ?? "",
    })),
    Object.fromEntries(
      Object.entries(row.channels).map(([id, facts]): [string, ChannelFacts] => [
        id,
        { display_name: facts.display_name, handle: null },
      ]),
    ),
  );
  return sharePreview.parse({
    variants: views.map((view, ref) => {
      const target = row.targets[ref];
      return {
        ref,
        channel_name: view.channel.display_name,
        locale: view.locale,
        post_type: view.post_type,
        text: tokenize(view.text),
        parts: view.parts.map((part) => ({ kind: part.kind, text: tokenize(part.text) })),
        media: shownFiles(view, row.ready_copies),
        ...shownExtras(view, providers[row.channels[view.channel.id]?.provider_id ?? ""]?.manifest),
        schedule:
          target?.local_due && target.due_tz && target.due_at
            ? { local_due: target.local_due, due_tz: target.due_tz, due_at: target.due_at }
            : null,
        published_at: target?.published_at ?? null,
      };
    }),
    can_comment: row.can_comment,
    expires_at: row.expires_at,
  });
}
