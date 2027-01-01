import { i18n, type MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { REJECT_REASONS, type RejectReason } from "@shoutory/core/media";
import { z } from "zod";
import { ApiError } from "../../http/client";
import { keyWords } from "../../i18n/reason-words";

export const asApiError = (error: unknown): ApiError => {
  if (error instanceof ApiError) return error;
  throw error;
};

export const mediaSchema = z.object({
  id: z.uuid(),
  file_name: z.string(),
  mime: z.string(),
  state: z.string(),
  reject_reason: z.string().nullable(),
  tags: z.array(z.string()),
  alt_text: z.string().nullable(),
  derivatives: z.record(z.string(), z.string()),
  actions: z.array(z.string()),
  /** A picture that moves; said by the read of one file, and only of such a one. */
  animated: z.boolean().optional(),
});
export type Media = z.infer<typeof mediaSchema>;

export const detailSchema = mediaSchema.extend({
  byte_size: z.number(),
  width: z.number().nullable(),
  height: z.number().nullable(),
  duration_ms: z.number().nullable(),
  created_at: z.iso.datetime({ offset: true }),
  in_library: z.boolean(),
  post_count: z.number().int(),
});
export type Detail = z.infer<typeof detailSchema>;

// The server's bounds, checked first so a long name or tag is named before anything is sent.
export const NAME_MAX = 255;
export const TAG_MAX = 64;
export const TAGS_MAX = 32;
export const CONTROL = /\p{Cc}/u;
export const TAG_INVALID = msg({
  id: "media.edit.tag_invalid",
  message: "Use at most 64 characters, on one line.",
});
export const TAGS_FULL = msg({ id: "media.edit.tags_full", message: "A file can have at most 32 tags." });
export const NOT_READY = msg({
  id: "media.delete.not_now",
  message: "This file can be deleted once it is ready.",
});

type Refusal = "refused" | "media_in_use" | "not_deletable" | "forbidden" | "failed";

export const DELETE_WHAT: Record<Exclude<Refusal, "refused">, MessageDescriptor> = {
  media_in_use: msg({ id: "media.delete.in_use.what", message: "This file is in use" }),
  not_deletable: msg({ id: "media.delete.not_deletable.what", message: "This file cannot be deleted now" }),
  forbidden: msg({ id: "media.delete.forbidden.what", message: "You cannot delete this file" }),
  failed: msg({ id: "media.delete.failed.what", message: "We could not delete this file" }),
};

export const SAVE_WHAT: Record<"refused" | "forbidden" | "failed", MessageDescriptor> = {
  refused: msg({ id: "media.edit.refused.what", message: "The name or a tag was not accepted" }),
  forbidden: msg({ id: "media.edit.forbidden.what", message: "You cannot change this file" }),
  failed: msg({ id: "media.edit.failed.what", message: "We could not save your changes" }),
};

export function deleteRefusal(error: ApiError): keyof typeof DELETE_WHAT {
  const reason = error.status === 409 ? error.details?.reason : undefined;
  if (reason === "media_in_use" || reason === "not_deletable") return reason;
  return error.state === "forbidden" ? "forbidden" : "failed";
}

export function saveRefusal(error: ApiError): keyof typeof SAVE_WHAT {
  if (error.code === "validation_failed") return "refused";
  return error.state === "forbidden" ? "forbidden" : "failed";
}

export const fitSchema = z.object({
  data: z.array(
    z.object({
      channel_id: z.uuid(),
      ok: z.boolean(),
      reason: z.string().optional(),
      /** The channel is sent a smaller copy of the file. */
      fitted: z.boolean().optional(),
    }),
  ),
  meta: z.object({ next_cursor: z.string().nullable() }),
});
export type Fit = z.infer<typeof fitSchema>["data"][number];

export const LISTED_STATES = [
  "pending_upload",
  "uploaded",
  "scanning",
  "processing",
  "ready",
  "rejected",
] as const;
type ListedState = (typeof LISTED_STATES)[number];

export const STATE_WORDS: Record<ListedState, MessageDescriptor> = {
  pending_upload: msg({ id: "media.state.pending_upload", message: "Waiting for upload" }),
  uploaded: msg({ id: "media.state.uploaded", message: "Uploaded" }),
  scanning: msg({ id: "media.state.scanning", message: "Checking" }),
  processing: msg({ id: "media.state.processing", message: "Processing" }),
  ready: msg({ id: "media.state.ready", message: "Ready" }),
  rejected: msg({ id: "media.state.rejected", message: "Rejected" }),
};
export const UNKNOWN_STATE = msg({ id: "media.state.unknown", message: "Unknown state" });

// No file is rejected with these, so the reason catalogue has no entry for them.
const OWN_REASONS: Partial<Record<RejectReason, MessageDescriptor>> = {
  too_many: msg({ id: "media.reason.too_many", message: "There are more files than allowed." }),
  infected: msg({ id: "media.reason.infected", message: "The safety check found a threat in this file." }),
};
const UNKNOWN_REASON = msg({ id: "media.reason.unknown", message: "This file cannot be used." });

/** Why a file is rejected, or why a channel would not take it. */
export function rejectWords(reason: string | null): string {
  const known = reasonOf(reason);
  if (known === "unknown") return i18n._(UNKNOWN_REASON);
  const own = OWN_REASONS[known];
  return own ? i18n._(own) : (keyWords(`file.${known}`)?.message ?? i18n._(UNKNOWN_REASON));
}

const DOWN = msg({ id: "media.fit.provider_unavailable", message: "The network is not available now." });
const CANNOT = msg({ id: "media.fit.capability_missing", message: "This channel cannot take this type." });
const FIT_ONLY_WORDS: Record<string, MessageDescriptor> = {
  provider_unavailable: DOWN,
  capability_missing: CANNOT,
};
const FIT_UNKNOWN = msg({ id: "media.fit.unknown", message: "This channel cannot take this file." });

export const fitWords = (reason: string | undefined): string => {
  if (reasonOf(reason ?? null) !== "unknown") return rejectWords(reason ?? null);
  return i18n._((reason !== undefined && FIT_ONLY_WORDS[reason]) || FIT_UNKNOWN);
};

const COPY_WORDS: Record<string, MessageDescriptor> = {
  thumb: msg({ id: "media.copy.thumb", message: "Thumbnail" }),
  stripped: msg({ id: "media.copy.stripped", message: "Copy without location data" }),
};
const OTHER_COPY = msg({ id: "media.copy.other", message: "Other copy" });
export const copyWords = (profile: string) => COPY_WORDS[profile] ?? OTHER_COPY;

const COPY_STATE_WORDS: Record<string, MessageDescriptor> = {
  pending: msg({ id: "media.copy_state.pending", message: "Being made" }),
  ready: msg({ id: "media.copy_state.ready", message: "Ready" }),
  failed: msg({ id: "media.copy_state.failed", message: "Could not be made" }),
};
export const copyStateWords = (state: string) => COPY_STATE_WORDS[state] ?? UNKNOWN_STATE;

export const stateOf = (state: string): ListedState | "unknown" =>
  LISTED_STATES.find((known) => known === state) ?? "unknown";

export const reasonOf = (reason: string | null): RejectReason | "unknown" =>
  REJECT_REASONS.find((known) => known === reason) ?? "unknown";

export const kindOf = (mime: string): "image" | "video" => (mime.startsWith("video/") ? "video" : "image");

/** A thumbnail is served only for a ready image whose thumbnail is ready; the stored type decides, never the name. */
export const hasThumb = (media: Media) =>
  media.state === "ready" && kindOf(media.mime) === "image" && media.derivatives.thumb === "ready";
