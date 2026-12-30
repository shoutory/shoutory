import { type Cells, COLUMNS, isSettingColumn } from "@shoutory/core/import/columns";
import { z } from "zod";
import type { ExportRow } from "./export-rows.js";
import type { Lost } from "./export-words.js";

// The stored variant as the import's columns, and the names of what the columns cannot hold.
const variant = z.object({
  post_type: z.string(),
  text: z.string(),
  parts: z.array(z.object({ kind: z.string() })),
  settings: z.record(z.string(), z.unknown()),
  media: z.array(
    z.object({ media_id: z.string(), alt_text: z.string().nullish(), crop: z.unknown().optional() }),
  ),
  card: z.unknown().optional(),
});
type Stored = z.infer<typeof variant>;

/** The post types the import makes again from the files of a row. */
const MADE_BY_IMPORT: ReadonlySet<string> = new Set(["text", "image", "multi_image", "video"]);
const NAMED_SETTINGS: ReadonlySet<string> = new Set(["title", "first_comment"]);

const scalar = (value: unknown): value is string | number | boolean =>
  typeof value === "string" ? value !== "" : typeof value === "number" || typeof value === "boolean";

const columnOf = (key: string): string => (NAMED_SETTINGS.has(key) ? key : `setting.${key}`);
const held = (key: string, value: unknown): boolean =>
  (NAMED_SETTINGS.has(key) || isSettingColumn(columnOf(key))) && scalar(value);

const altTexts = (body: Stored): string[] => [...new Set(body.media.map((one) => one.alt_text ?? ""))];

function lostOf(body: Stored, row: ExportRow): Lost[] {
  const has = (kind: string) => body.parts.some((part) => part.kind === kind);
  const found: [boolean, Lost][] = [
    [has("thread_reply"), "thread"],
    [has("first_comment"), "first_comment"],
    [row.localised, "language"],
    [row.marked, "ai_mark"],
    [body.media.some((one) => one.crop != null), "crop"],
    [altTexts(body).length > 1, "descriptions"],
    [body.card != null, "card"],
    [!MADE_BY_IMPORT.has(body.post_type), "kind"],
    [Object.entries(body.settings).some(([key, value]) => !held(key, value)), "settings"],
    [row.labels.some((name) => name.includes(";")), "label"],
  ];
  return found.flatMap(([lost, name]) => (lost ? [name] : []));
}

export interface ExportLine {
  cells: Record<string, string>;
  lost: Lost[];
}

export function exportLine(row: ExportRow): ExportLine {
  const body = variant.parse(row.body);
  const settings = Object.entries(body.settings).filter(([key, value]) => held(key, value));
  const alt = altTexts(body);
  const cells: Cells = {
    ...(Object.fromEntries(COLUMNS.map((name) => [name, ""])) as Cells),
    ...Object.fromEntries(settings.map(([key, value]) => [columnOf(key), String(value)])),
    local_date: row.local_date ?? "",
    local_time: row.local_time ?? "",
    text: body.text,
    time_zone: row.zone ?? "",
    fold: row.local_date === null ? "" : (row.fold ?? ""),
    media_ids: body.media.map((one) => one.media_id).join(";"),
    labels: row.labels.filter((name) => !name.includes(";")).join(";"),
    campaign: row.campaign ?? "",
    alt_text: alt.length === 1 ? (alt[0] as string) : "",
  };
  return { cells: cells as Record<string, string>, lost: lostOf(body, row) };
}
