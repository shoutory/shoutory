import { type Cells, COLUMNS, isSettingColumn, type SettingColumn } from "../import/columns.js";

const BOM = String.fromCodePoint(0xfeff);
// A spreadsheet reads a cell that starts with one of these as a formula. Quotes before one are counted in, so that the
// quote added here is the only one the reader takes away again.
const FORMULA_START = /^'*[=+\-@\t\r]/;
const NEEDS_QUOTES = /[",\r\n]/;

function cellOf(value: string): string {
  const safe = FORMULA_START.test(value) ? `'${value}` : value;
  return NEEDS_QUOTES.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

const lineOf = (cells: readonly string[]): string => `${cells.map(cellOf).join(",")}\r\n`;

/** The byte order mark and the header line: written once, at the start of a file built in parts. */
export function csvHead(header: readonly string[]): string {
  return `${BOM}${lineOf(header)}`;
}

/** The lines of some rows, for a file built in parts; formula starts are neutralised. */
export function csvRows(rows: readonly (readonly string[])[]): string {
  return rows.map(lineOf).join("");
}

/** UTF-8 with a byte order mark and CRLF line ends, as a spreadsheet opens it; formula starts are neutralised. */
export function writeCsv(header: readonly string[], rows: readonly (readonly string[])[]): string {
  return csvHead(header) + csvRows(rows);
}

const EXAMPLE: Cells = {
  channels: "00000000-0000-7000-8000-000000000000",
  local_date: "2030-01-31",
  local_time: "09:30",
  text: "Hello from my first imported post",
  time_zone: "",
  fold: "",
  media_ids: "",
  labels: "",
  campaign: "",
  link: "",
  title: "",
  alt_text: "",
  first_comment: "",
  media_urls: "",
};

/** The template with its one example row; `channelId` is written into it in place of the zero id. */
export function templateCsv(channelId?: string): string {
  const example = channelId === undefined ? EXAMPLE : { ...EXAMPLE, channels: channelId };
  return writeCsv(COLUMNS, [COLUMNS.map((name) => example[name])]);
}

export interface FailedRow {
  cells: Cells;
  reasons: readonly string[];
}

/** The setting columns that any failed row holds, in name order, so the file uploads again with every value. */
const settingColumnsOf = (rows: readonly FailedRow[]): SettingColumn[] =>
  [...new Set(rows.flatMap((row) => Object.keys(row.cells).filter(isSettingColumn)))].sort();

export function errorsCsv(rows: readonly FailedRow[]): string {
  const extra = settingColumnsOf(rows);
  const columns = [...COLUMNS, ...extra];
  return writeCsv(
    [...columns, "errors"],
    rows.map((row) => [
      ...columns.map((name) => (row.cells as Record<string, string | undefined>)[name] ?? ""),
      row.reasons.join(";"),
    ]),
  );
}
