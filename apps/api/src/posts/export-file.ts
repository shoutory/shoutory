import { csvHead, csvRows } from "@shoutory/core/export/csv";
import { COLUMNS, IMPORT_LIMITS } from "@shoutory/core/import/columns";
import { parseImportFile } from "@shoutory/core/import/csv";
import type { TenantTx } from "@shoutory/db/context";
import { zoneOf } from "../context/workspace-time.js";
import { Refusal } from "../errors/refusal.js";
import { type ExportLine, exportLine } from "./export-cells.js";
import { type ExportFilter, type ExportRow, readExportRows } from "./export-rows.js";
import { EXPORT_WORDS, type ExportLanguage } from "./export-words.js";

// The posts of a filter as a file the import takes back: at most what one import takes, else nothing.
const tooLarge = () =>
  new Refusal("unprocessable_content", "too many posts for one file: narrow the list with a filter", {
    details: { reason: "export_too_large" },
  });

// Rows of one post that came out alike in every column are one row for all their channels.
function merged(rows: readonly ExportRow[]): ExportLine[] {
  const lines = new Map<string, { channels: Set<string>; line: ExportLine }>();
  for (const row of rows) {
    const line = exportLine(row);
    const key = `${row.post_id} ${JSON.stringify(line.cells)}`;
    const same = lines.get(key) ?? { channels: new Set<string>(), line: { ...line, lost: [] } };
    for (const channel of row.channels) same.channels.add(channel);
    same.line.lost = [...new Set([...same.line.lost, ...line.lost])];
    lines.set(key, same);
  }
  return [...lines.values()].map(({ channels, line }) => ({
    ...line,
    cells: { ...line.cells, channels: [...channels].sort().join(";") },
  }));
}

// Asked of the import's own reader, which has more than one limit on a row.
function tooLongToImport(head: string, line: string): boolean {
  const read = parseImportFile(new TextEncoder().encode(head + line));
  return !read.ok && (read.reason === "record_too_large" || read.reason === "malformed_csv");
}

// A row the import would refuse is written whole all the same, and its errors cell says so.
function rowOf(head: string, cells: readonly string[], lost: ExportLine["lost"], language: ExportLanguage) {
  const words = EXPORT_WORDS[language];
  const missing = lost.length ? words.head + lost.map((name) => words[name]).join(words.between) : "";
  const line = csvRows([[...cells, missing]]);
  if (!tooLongToImport(head, line)) return line;
  return csvRows([[...cells, [missing, words.too_long].filter(Boolean).join(". ")]]);
}

/** The file's lines, each held once. */
function textOf(lines: readonly ExportLine[], language: ExportLanguage): string[] {
  const settings = new Set(lines.flatMap((line) => Object.keys(line.cells)));
  const columns: string[] = [...COLUMNS, ...[...settings].filter((name) => name.includes(".")).sort()];
  let bytes = 0;
  const kept = (text: string) => {
    bytes += Buffer.byteLength(text);
    if (bytes > IMPORT_LIMITS.bytes) throw tooLarge();
    return text;
  };
  const head = csvHead([...columns, "errors"]);
  return [
    kept(head),
    ...lines.map(({ cells, lost }) =>
      kept(
        rowOf(
          head,
          columns.map((name) => cells[name] ?? ""),
          lost,
          language,
        ),
      ),
    ),
  ];
}

export async function postsFile(
  tx: TenantTx,
  workspaceId: string,
  filter: ExportFilter,
  language: ExportLanguage,
): Promise<string[]> {
  const zone = await zoneOf(tx, workspaceId);
  const rows = await readExportRows(tx, workspaceId, filter, { rows: IMPORT_LIMITS.rows + 1, zone });
  if (rows.length > IMPORT_LIMITS.rows || (rows[0]?.posts ?? 0) > IMPORT_LIMITS.rows) throw tooLarge();
  return textOf(merged(rows), language);
}
