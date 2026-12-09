import { CsvError, parse } from "csv-parse/sync";

export const IMPORT_LIMITS = {
  rows: 500,
  bytes: 2 * 1024 * 1024,
  openJobs: 10,
  recordChars: 16384,
  labelsPerRow: 10,
  /** Public media links a row may name. */
  urlsPerRow: 4,
  /** What one job may fetch in all. */
  jobFetchBytes: 2 * 1024 * 1024 * 1024,
  /** Fetches of one job that run at once. */
  jobFetches: 2,
} as const;

export const REQUIRED_COLUMNS = ["channels"] as const;
export const OPTIONAL_COLUMNS = [
  "local_date",
  "local_time",
  "text",
  "time_zone",
  "fold",
  "media_ids",
  "labels",
  "campaign",
  "link",
  "title",
  "alt_text",
  "first_comment",
  "media_urls",
] as const;
export const COLUMNS = [...REQUIRED_COLUMNS, ...OPTIONAL_COLUMNS] as const;
export type Column = (typeof COLUMNS)[number];
export type SettingColumn = `setting.${string}`;
export type Cells = Record<Column, string> & Partial<Record<SettingColumn, string>>;

const SETTING_COLUMN = /^setting\.[a-z][a-z0-9_]{0,39}$/;
export const isSettingColumn = (name: string): name is SettingColumn => SETTING_COLUMN.test(name);

export interface ImportRow {
  /** The place of the row among the data rows of the file, the first being 1. */
  rowNo: number;
  cells: Cells;
}

export type FileRefusal =
  | {
      ok: false;
      reason:
        | "not_utf8"
        | "contains_nul"
        | "malformed_csv"
        | "too_many_rows"
        | "no_known_column"
        | "no_rows"
        | "record_too_large";
    }
  | { ok: false; reason: "missing_column" | "unknown_column" | "repeated_column"; columns: string[] };

export type ParsedFile = { ok: true; rows: ImportRow[] } | FileRefusal;

const DELIMITERS = [",", ";", "\t"] as const;
const KNOWN: ReadonlySet<string> = new Set(COLUMNS);
const decoder = new TextDecoder("utf-8", { fatal: true });

const normalise = (name: string) => name.trim().toLowerCase();

// The delimiter that splits the header into the most known names; the first of the list on a tie. The header is read
// as CSV, so a quoted name is one name.
function delimiterOf(text: string): string | undefined {
  let best: string | undefined;
  let most = 0;
  for (const delimiter of DELIMITERS) {
    const header = records(text, delimiter, 1)?.[0] ?? [];
    const known = header.filter((name) => KNOWN.has(normalise(name))).length;
    if (known > most) {
      best = delimiter;
      most = known;
    }
  }
  return best;
}

// The error file ends with this column; its cells are never read, so a fixed error file can be uploaded again.
const IGNORED_COLUMN = "errors";

function headerRefusal(names: readonly string[]): FileRefusal | undefined {
  const unknown = names.filter(
    (name) => !KNOWN.has(name) && !isSettingColumn(name) && name !== IGNORED_COLUMN,
  );
  if (unknown.length > 0) return { ok: false, reason: "unknown_column", columns: unknown };
  const repeated = [...new Set(names.filter((name, at) => names.indexOf(name) !== at))];
  if (repeated.length > 0) return { ok: false, reason: "repeated_column", columns: repeated };
  const missing = REQUIRED_COLUMNS.filter((name) => !names.includes(name));
  return missing.length > 0 ? { ok: false, reason: "missing_column", columns: missing } : undefined;
}

// A cell written with a neutralising quote in front of a formula character (see the writer) gets the quote removed.
const NEUTRALISED = /^'(?=[=+\-@\t\r])/;

// The stored row is a jsonb of the cells with a 65536-byte bound; its text form adds a space after each colon and comma,
// which the margin covers.
const STORED_ROW_BYTES = 65536 - 64;

function toRow(names: readonly string[], record: readonly string[], rowNo: number): ImportRow | undefined {
  if (record.every((cell) => cell.trim() === "")) return undefined;
  const cells = Object.fromEntries(COLUMNS.map((name) => [name, ""])) as Cells;
  names.forEach((name, at) => {
    const cell = (record[at] ?? "").replace(NEUTRALISED, "");
    if (name === IGNORED_COLUMN || (isSettingColumn(name) && cell === "")) return;
    (cells as Record<string, string>)[name] = cell;
  });
  return { rowNo, cells };
}

const storedBytes = (cells: Cells) => new TextEncoder().encode(JSON.stringify(cells)).length;

function records(text: string, delimiter: string, to = IMPORT_LIMITS.rows + 2): string[][] | undefined {
  try {
    return parse(text, {
      delimiter,
      skip_empty_lines: true,
      max_record_size: IMPORT_LIMITS.recordChars,
      // The header, every allowed row and one more, so that one row too many is seen and the rest is never read.
      to,
    }) as string[][];
  } catch (error) {
    if (error instanceof CsvError) return undefined;
    throw error;
  }
}

/** Decodes, finds the delimiter, checks the header against the template and returns the rows; nothing is guessed. */
export function parseImportFile(bytes: Uint8Array): ParsedFile {
  let text: string;
  try {
    text = decoder.decode(bytes);
  } catch (error) {
    if (error instanceof TypeError) return { ok: false, reason: "not_utf8" };
    throw error;
  }
  if (text.includes("\u0000")) return { ok: false, reason: "contains_nul" };
  const delimiter = delimiterOf(text);
  if (delimiter === undefined) return { ok: false, reason: "no_known_column" };
  const found = records(text, delimiter);
  const [header, ...body] = found ?? [];
  if (header === undefined) return { ok: false, reason: "malformed_csv" };
  const names = header.map(normalise);
  const refused = headerRefusal(names);
  if (refused) return refused;
  if (body.length > IMPORT_LIMITS.rows) return { ok: false, reason: "too_many_rows" };
  const rows = body.flatMap((record, at) => toRow(names, record, at + 1) ?? []);
  if (rows.length === 0) return { ok: false, reason: "no_rows" };
  if (rows.some((row) => storedBytes(row.cells) > STORED_ROW_BYTES))
    return { ok: false, reason: "record_too_large" };
  return { ok: true, rows };
}
