import { zoneIsKnown } from "../time/resolve-local.js";
import { type Cells, type Column, IMPORT_LIMITS, isSettingColumn, type SettingColumn } from "./columns.js";

export type RowReason =
  | "channels_required"
  | "unknown_channel"
  | "channel_not_connected"
  | "duplicate_channel"
  | "bad_date"
  | "bad_time"
  | "bad_zone"
  | "bad_fold"
  | "text_has_nul"
  | "unknown_media"
  | "mixed_media"
  | "unknown_label"
  | "too_many_labels"
  | "unknown_campaign"
  | "campaign_archived"
  | "text_or_media_required"
  | "too_many_media_urls";

export interface RowIssue {
  reason: RowReason;
  column: Column | SettingColumn;
  /** The form a date or time must have. */
  form?: string;
}

/** What the workspace holds, read once for the whole file; an id of another workspace is simply not in it. */
export interface RowContext {
  defaultZone: string;
  channels: ReadonlyMap<string, { connected: boolean }>;
  labels: ReadonlyMap<string, string>;
  campaigns: ReadonlyMap<string, { id: string; archived: boolean }>;
  media: ReadonlyMap<string, "image" | "video">;
}

export interface RowValue {
  channelIds: string[];
  /** Null when the row has no written date and time: the server picks the next free slot. */
  localDue: string | null;
  zone: string;
  fold: "earlier" | "later" | null;
  text: string;
  mediaIds: string[];
  labelIds: string[];
  campaignId: string | null;
  link: string;
  title: string;
  altText: string;
  firstComment: string;
  mediaUrls: string[];
  /** The `setting.<key>` columns, by key. */
  settings: Record<string, string>;
}

export type RowResult = { ok: true; value: RowValue } | { ok: false; reasons: RowIssue[] };

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME = /^(\d{2}):(\d{2})$/;

const list = (cell: string) =>
  cell
    .split(";")
    .map((item) => item.trim())
    .filter((item) => item !== "");

function dateIsReal(text: string): boolean {
  const found = DATE.exec(text);
  if (!found) return false;
  const [year, month, day] = [Number(found[1]), Number(found[2]), Number(found[3])];
  const at = new Date(Date.UTC(year, month - 1, day));
  return at.getUTCFullYear() === year && at.getUTCMonth() === month - 1 && at.getUTCDate() === day;
}

function timeIsReal(text: string): boolean {
  const found = TIME.exec(text);
  return found !== null && Number(found[1]) < 24 && Number(found[2]) < 60;
}

function channelsOf(cell: string, context: RowContext, issues: RowIssue[]): string[] {
  const ids = list(cell).map((id) => id.toLowerCase());
  const at = (reason: RowReason) => issues.push({ reason, column: "channels" });
  if (ids.length === 0) at("channels_required");
  if (new Set(ids).size !== ids.length) at("duplicate_channel");
  const known = ids.map((id) => context.channels.get(id));
  if (known.some((channel) => channel === undefined)) at("unknown_channel");
  else if (known.some((channel) => channel?.connected !== true)) at("channel_not_connected");
  return [...new Set(ids)];
}

function whenOf(cells: Cells, issues: RowIssue[]): string | null {
  const date = cells.local_date.trim();
  const time = cells.local_time.trim();
  if (date === "" && time === "") return null;
  if (!dateIsReal(date)) issues.push({ reason: "bad_date", column: "local_date", form: "YYYY-MM-DD" });
  if (!timeIsReal(time)) issues.push({ reason: "bad_time", column: "local_time", form: "HH:MM" });
  return `${date}T${time}`;
}

function linksOf(cell: string, issues: RowIssue[]): string[] {
  const urls = [...new Set(list(cell))];
  if (urls.length > IMPORT_LIMITS.urlsPerRow)
    issues.push({ reason: "too_many_media_urls", column: "media_urls" });
  return urls;
}

function settingsOf(cells: Cells): Record<string, string> {
  const found = Object.entries(cells).filter(
    ([name, value]) => isSettingColumn(name) && typeof value === "string" && value.trim() !== "",
  );
  return Object.fromEntries(
    found.map(([name, value]) => [name.slice("setting.".length), String(value).trim()]),
  );
}

const typed = (cell: string, declared: string | number | boolean | undefined): string | number | boolean => {
  if (typeof declared === "boolean" && /^(true|false)$/i.test(cell)) return cell.toLowerCase() === "true";
  if (typeof declared === "number" && /^-?\d+$/.test(cell) && Number.isSafeInteger(Number(cell))) {
    return Number(cell);
  }
  return cell;
};

/** Each cell of a setting read as the type the channel declares for it; a cell that does not fit stays text. */
export function typeSettings(
  settings: Readonly<Record<string, string>>,
  declared: Readonly<Record<string, string | number | boolean>>,
): Record<string, string | number | boolean> {
  return Object.fromEntries(Object.entries(settings).map(([key, cell]) => [key, typed(cell, declared[key])]));
}

function mediaOf(cell: string, context: RowContext, issues: RowIssue[]): string[] {
  const ids = [...new Set(list(cell).map((id) => id.toLowerCase()))];
  const kinds = ids.map((id) => context.media.get(id));
  if (kinds.some((kind) => kind === undefined)) issues.push({ reason: "unknown_media", column: "media_ids" });
  else if (new Set(kinds).size > 1) issues.push({ reason: "mixed_media", column: "media_ids" });
  return ids;
}

function labelsOf(cell: string, context: RowContext, issues: RowIssue[]): string[] {
  const names = [...new Set(list(cell).map((name) => name.toLowerCase()))];
  if (names.length > IMPORT_LIMITS.labelsPerRow) issues.push({ reason: "too_many_labels", column: "labels" });
  const ids = names.map((name) => context.labels.get(name));
  if (ids.some((id) => id === undefined)) issues.push({ reason: "unknown_label", column: "labels" });
  return ids.filter((id): id is string => id !== undefined);
}

function campaignOf(cell: string, context: RowContext, issues: RowIssue[]): string | null {
  const name = cell.trim().toLowerCase();
  if (name === "") return null;
  const campaign = context.campaigns.get(name);
  if (!campaign) issues.push({ reason: "unknown_campaign", column: "campaign" });
  else if (campaign.archived) issues.push({ reason: "campaign_archived", column: "campaign" });
  return campaign?.id ?? null;
}

function foldOf(cell: string, issues: RowIssue[]): "earlier" | "later" | null {
  const word = cell.trim().toLowerCase();
  if (word === "") return null;
  if (word === "earlier" || word === "later") return word;
  issues.push({ reason: "bad_fold", column: "fold" });
  return null;
}

function zoneOf(cell: string, context: RowContext, issues: RowIssue[]): string {
  const zone = cell.trim() === "" ? context.defaultZone : cell.trim();
  if (!zoneIsKnown(zone)) issues.push({ reason: "bad_zone", column: "time_zone" });
  return zone;
}

/**
 * The shape of one row against what the workspace holds. What needs a channel's manifest or the clock (text count, media
 * rules, a time in a gap or in the past) is checked by the server, with the same reason codes it uses everywhere.
 */
export function validateRow(cells: Cells, context: RowContext): RowResult {
  const issues: RowIssue[] = [];
  const channelIds = channelsOf(cells.channels, context, issues);
  const localDue = whenOf(cells, issues);
  const zone = zoneOf(cells.time_zone, context, issues);
  const fold = foldOf(cells.fold, issues);
  if (cells.text.includes("\u0000")) issues.push({ reason: "text_has_nul", column: "text" });
  const mediaIds = mediaOf(cells.media_ids, context, issues);
  const labelIds = labelsOf(cells.labels, context, issues);
  const campaignId = campaignOf(cells.campaign, context, issues);
  const mediaUrls = linksOf(cells.media_urls, issues);
  if (cells.text.trim() === "" && mediaIds.length === 0 && mediaUrls.length === 0)
    issues.push({ reason: "text_or_media_required", column: "text" });
  if (issues.length > 0) return { ok: false, reasons: issues };
  return {
    ok: true,
    value: {
      channelIds,
      localDue,
      zone,
      fold,
      text: cells.text,
      mediaIds,
      labelIds,
      campaignId,
      link: cells.link.trim(),
      title: cells.title.trim(),
      altText: cells.alt_text.trim(),
      firstComment: cells.first_comment.trim(),
      mediaUrls,
      settings: settingsOf(cells),
    },
  };
}
